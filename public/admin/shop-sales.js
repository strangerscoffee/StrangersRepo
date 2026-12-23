// Admin → Wholesale → Insights → Shop sales (the owner's request, 22 Dec 2026): sales from the Zettle tills in each
// shop, read by the Worker (src/shopSales.ts). Each shop counts as demand (in the sales, forecast and roast plan, like a
// customer), view only (shops that already order through the trade site) or is left out. Only products checked as a
// coffee and bag weight count. Loaded by wholesale-insights.js when the view is opened.
export function createShopSales({ api, html, raw, svg, put, openSheet, closeSheet, toast, rerender }) {
  const root = "/api/admin/wholesale/insights/shops";
  const ROLES = [["demand", "Counts as demand"], ["view", "View only"], ["off", "Left out"]];
  const ROLE_TEXT = {
    demand: "In Insights' sales, forecast and roast plan, like a customer.",
    view: "Shown here only: this shop's coffee already counts through its trade orders.",
    off: "Not shown or counted.",
  };
  // Periods and comparisons (the owner's request, 23 Dec 2026), remembered on this device.
  const PERIODS = [["today", "Today"], ["yesterday", "Yesterday"], ["week", "This week"], ["month", "Month to date"], ["lastmonth", "Last month"], ["custom", "Custom"]];
  const COMPARES = [["year", "Last year"], ["previous", "Previous period"], ["none", "No comparison"]];
  const COMPARE_WORDS = { year: "last year", previous: "the previous period" };
  const KEY = "sc.admin.shopSales";
  let pick = { period: "month", compare: "year", from: "", to: "", hidden: [], only: null }, syncing = false, settingsOpen = false;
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

  function status(d) {
    if (!d.configured) return html`<p class="ins-note">Zettle isn't connected. Add the ZETTLE_CLIENT_ID and ZETTLE_API_KEY secrets in Cloudflare.</p>`;
    const s = d.sync;
    const where = s.caughtUp ? `Up to date${s.refreshedAt ? `, last read ${time(s.refreshedAt)}` : ""}.`
      : s.through ? `Loading sales from ${day(d.from)}: done up to ${day(s.through)}. The rest loads by itself every few minutes.`
      : `Sales from ${day(d.from)} will start loading within a few minutes.`;
    const again = s.rereadingFrom ? html`<p class="hint">Reading earlier sales again to take discounts off and add Zettle's fees: up to ${day(s.rereadingFrom)} so far. Figures before then may still show full prices.</p>` : "";
    const fees = d.feeStatus?.error ? html`<p class="ins-note" role="status">${d.feeStatus.error}</p>` : "";
    return html`<p class="hint">${where}</p>${again}${fees}${s.error ? html`<p class="err" role="alert">${s.error}</p>` : ""}`;
  }

  function coffeeTable(site) {
    if (!site.coffees.length) return "";
    const sizes = [...new Set(site.coffees.flatMap(c => Object.keys(c.bags)))].sort((a, b) => Number(a) - Number(b));
    const total = site.coffees.reduce((t, c) => t + c.grams, 0);
    return html`<h5 class="shop-sub">Coffee bags</h5><div class="ins-table-wrap" tabindex="0" role="region" aria-label="${site.name}: coffee sold"><table class="ins-table">
      <thead><tr><th scope="col">Coffee</th><th scope="col" class="num">Weight</th>${sizes.map(s => html`<th scope="col" class="num">${size(s)} bags</th>`)}<th scope="col" class="num">Till sales</th></tr></thead>
      <tbody>${site.coffees.map(c => html`<tr><th scope="row">${c.title}</th><td class="num">${kg(c.grams)}</td>${sizes.map(s => html`<td class="num">${c.bags[s] ? n(c.bags[s]) : "–"}</td>`)}<td class="num">${money(c.pence)}</td></tr>`)}</tbody>
      <tfoot><tr><th scope="row">Total</th><td class="num">${kg(total)}</td>${sizes.map(() => html`<td></td>`)}<td class="num">${money(site.coffees.reduce((t, c) => t + c.pence, 0))}</td></tr></tfoot></table></div>`;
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
  const paidLine = m => {
    if (!m || !(m.card || m.cash || m.other)) return "";
    const parts = [m.card ? `Card ${money(m.card)}` : "", m.cash ? `Cash ${money(m.cash)}` : "", m.other ? `Other ${money(m.other)}` : ""].filter(Boolean).join(" · ");
    const fees = !m.card ? "" : m.feesRead
      ? html`<p class="hint shop-fees">Zettle fees ${pounds(m.fees)} (${Math.round(m.fees / m.card * 1000) / 10}% of card) · Paid into the bank ${pounds(m.bank)}</p>`
      : html`<p class="hint shop-fees">${m.feeCount ? "Zettle fees not read for every day yet" : "Zettle fees not read yet"}</p>`;
    return html`<p class="hint shop-paid">${parts}</p>${fees}`;
  };
  // `espresso`: about how much coffee went into the drinks (19 g a drink), whatever categories are shown.
  const figures = (t, then, espresso, paid) => html`<p class="shop-money">${pounds(t.pence)}</p><p class="hint">${t.bags ? `${n(t.bags)} ${t.bags === 1 ? "bag" : "bags"} of coffee · ${kg(t.grams)}` : "No coffee bags"}</p>${t.discount ? html`<p class="hint shop-discount">Discounts given ${money(t.discount)} (${Math.round(t.discount / (t.pence + t.discount) * 1000) / 10}% off full price)</p>` : ""}${espresso ? html`<p class="hint">About ${kg(espresso)} of espresso in drinks</p>` : ""}${paidLine(paid)}${change(t, then)}`;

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
    const y = v => (40 - v / max * 38).toFixed(2);
    const line = d.compareDays ? buckets.map((b, i) => `${(i * w + w / 2).toFixed(2)},${y(b.then)}`).join(" ") : "";
    const unit = size === 1 ? "day" : size === 7 ? "week" : "month";
    return html`<figure class="shop-chart"><figcaption class="hint">Takings by ${unit}, all shops${d.compareDays ? html`. <span class="shop-key">Line: ${COMPARE_WORDS[pick.compare]}</span>` : ""}</figcaption>
      <svg viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label="Till sales by ${unit}, highest ${money(Math.max(...buckets.map(b => b.pence)))}">
        ${buckets.map((b, i) => html`<rect x="${(i * w + w * 0.12).toFixed(2)}" y="${y(b.pence)}" width="${(w * 0.76).toFixed(2)}" height="${(40 - y(b.pence)).toFixed(2)}" rx="0.6"><title>${b.label}: ${money(b.pence)}${b.then != null ? `, ${COMPARE_WORDS[pick.compare]} ${money(b.then)}` : ""}</title></rect>`)}
        ${line ? html`<polyline points="${line}" fill="none" vector-effect="non-scaling-stroke"/>` : ""}</svg>
      <div class="shop-axis hint"><span>${buckets[0].label}</span><span>${buckets[buckets.length - 1].label}</span></div></figure>`;
  }

  function settings(d) {
    const shown = d.sites.filter(s => s.role !== "off"), off = d.sites.filter(s => s.role === "off");
    return html`<div class="shop-settings" id="shopSettings">
      <div class="row"><button class="btn soft" type="button" data-act="wh-ins-shop-products">Zettle products</button>${d.configured ? html`<button class="btn soft" type="button" data-act="wh-ins-shop-sync" ${syncing ? raw("disabled") : ""}>${svg("refresh")}${syncing ? "Reading…" : "Read from Zettle now"}</button>` : ""}</div>
      ${[...shown, ...off].map(site => html`<article class="shop-site"><h4>${site.name}</h4>${roleButtons(site)}<p class="hint">${ROLE_TEXT[site.role]}</p>${site.role !== "off" ? months(site) : ""}</article>`)}
    </div>`;
  }

  async function view() {
    const r = range();
    let d;
    try { d = await api("GET", `${root}?from=${r.from}&to=${r.to}${r.compare ? `&cfrom=${r.compare[0]}&cto=${r.compare[1]}` : ""}${pick.only ? `&only=${encodeURIComponent(pick.only)}` : pick.hidden.length ? `&hide=${encodeURIComponent(JSON.stringify(pick.hidden))}` : ""}`); }
    catch (error) { return html`<p class="err" role="alert">${error.message}</p>`; }
    const shown = d.sites.filter(s => s.role !== "off"), off = d.sites.filter(s => s.role === "off");
    return html`<section class="ins-section glass shop-sales" aria-labelledby="shopSalesTitle">
      <header class="ins-head"><h3 id="shopSalesTitle">Shop sales from Zettle</h3>
        <button class="btn sm soft" type="button" data-act="wh-ins-shop-settings" aria-expanded="${settingsOpen}" aria-controls="shopSettings">${svg("tune")}Settings</button></header>
      ${status(d)}
      ${d.toCheck ? html`<div class="ins-note group"><p><b>${d.toCheck === 1 ? "1 product needs" : `${d.toCheck} products need`} checking.</b> Only checked coffee products count.</p><button class="btn sm soft" type="button" data-act="wh-ins-shop-products">Check products</button></div>` : ""}
      ${settingsOpen ? settings(d) : ""}
      <div class="shop-filters">
        <div class="w-queue-controls" role="group" aria-label="Period">${PERIODS.map(([id, label]) =>
          html`<button class="btn sm soft" type="button" data-act="wh-ins-shop-period" data-id="${id}" aria-pressed="${String(pick.period === id)}">${label}</button>`)}</div>
        ${pick.period === "custom" ? html`<div class="shop-custom" role="group" aria-label="Custom dates"><label>From <input type="date" id="shopFrom" min="${d.from}" max="${d.today}" value="${r.from}" required></label>
          <label>To <input type="date" id="shopTo" min="${d.from}" max="${d.today}" value="${r.to}" required></label><button class="btn sm" type="button" data-act="wh-ins-shop-custom">Show</button></div>` : ""}
        <div class="w-queue-controls" role="group" aria-label="Compare with">${COMPARES.map(([id, label]) =>
          html`<button class="btn sm soft" type="button" data-act="wh-ins-shop-compare" data-id="${id}" aria-pressed="${String(pick.compare === id)}">${label}</button>`)}</div>
      </div>
      ${categorySwitches(d)}
      <p class="hint shop-period">Takings at the tills including VAT, after discounts, ${spanText(r.from, r.to)}${r.compare ? `, compared with ${spanText(...r.compare)}` : ""}${pick.only ? `. ${pick.only} only` : pick.hidden.length ? `. Not counted: ${pick.hidden.join(", ")}` : ""}.${pick.only || pick.hidden.length ? " Card, cash and fees are for every category." : ""}${pick.period === "today" ? " Today so far, read every 15 minutes; the comparison is that whole day." : ""}${r.compare && r.compare[0] < d.from ? ` Sales before ${day(d.from)} aren't loaded, so the comparison may be incomplete.` : ""}</p>
      ${shown.length ? html`<div class="shop-cards">${shown.map(site => html`<details class="shop-card"><summary><h4>${site.name}</h4>${figures(site.total, site.compare, site.espressoGrams, site.money)}<span class="hint shop-more">Details</span></summary>${categoryTable(site)}${coffeeTable(site)}</details>`)}</div>
        <div class="shop-card shop-all"><h4>All shops</h4>${figures(d.total, d.compareTotal, d.espresso?.grams, d.money)}</div>
        ${chart(d)}`
        : html`<p class="hint">No shops yet. They appear once the first sales are read.</p>`}
      ${off.length && !settingsOpen ? html`<p class="hint">Left out: ${off.map(s => s.name).join(", ")}. Change this in Settings.</p>` : ""}
    </section>`;
  }

  async function openProducts() {
    let p;
    try { p = await api("GET", root + "/products"); } catch (error) { toast(error.message); return; }
    const coffees = p.coffees;
    let showAll = false;
    const visible = () => p.products.map((x, i) => [x, i]).filter(([x]) => showAll || x.mapping.coffee || !x.reviewed && x.mapping.pack !== "ignore");
    const row = ([x, i]) => { const m = x.mapping, other = m.pack !== "ignore" && !m.coffee;
      return html`<tr data-shop-row="${i}"><th scope="row">${x.product}<small>${n(x.qty)} sold${x.first ? ` · ${day(x.first)}–${day(x.last)}` : ""}</small>${!x.reviewed && m.coffee ? html`<span class="pill warn">Check</span>` : ""}</th>
        <td><select data-map-coffee aria-label="Coffee for ${x.product}"><option value="">Not coffee</option>${coffees.map(c => html`<option value="${c.id}" ${m.coffee === c.id ? raw("selected") : ""}>${c.title}</option>`)}<option value="other" ${other ? raw("selected") : ""}>Past coffee (not on the website)</option></select>
          <input data-map-title type="text" maxlength="120" placeholder="Coffee name" value="${other ? m.title : pastName(x.product)}" aria-label="Coffee name for ${x.product}" ${other ? "" : raw("hidden")}></td>
        <td><select data-map-pack aria-label="Bag size for ${x.product}">${[["quarter", "250 g bag"], ["half", "500 g bag"], ["kilo", "1 kg bag"], ["other", "Other weight"]].map(([v, l]) => html`<option value="${v}" ${m.pack === v ? raw("selected") : ""}>${l}</option>`)}</select>
          <input data-map-grams type="number" min="1" max="100000" placeholder="g each" value="${m.pack === "other" ? m.grams : ""}" aria-label="Grams per bag for ${x.product}" ${m.pack === "other" ? "" : raw("hidden")}></td></tr>`; };
    const body = () => html`<div class="ins-table-wrap"><table class="ins-table ins-map"><thead><tr><th scope="col">Zettle product</th><th scope="col">Coffee</th><th scope="col">Bag</th></tr></thead><tbody id="shopMapRows">${visible().map(row)}</tbody></table></div>`;
    const draw = () => {
      const holder = document.getElementById("shopMapHolder");
      if (!holder) return;
      put(holder, body());
      document.querySelectorAll("[data-shop-row]").forEach(tr => { tr.querySelector("[data-map-pack]").disabled = !tr.querySelector("[data-map-coffee]").value; });
    };
    openSheet(html`<div class="w-sheet ins-products"><div class="wp-sheet-head"><div><h2 id="sheetTitle" tabindex="-1">Zettle products</h2><p class="hint">Which coffee and bag size each product sold in the shops is. Drinks, food and anything else stay as Not coffee. A coffee you no longer sell is a Past coffee: it counts under its own name without being on the website. Saving marks every product shown as checked.</p></div><button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></div>
      <label class="check"><input type="checkbox" id="shopShowAll"> Show every product (${p.products.length})</label>
      <div id="shopMapHolder">${body()}</div>
      <p class="err" id="shopMapErr" role="alert" hidden></p>
      <div class="row w-actions"><button class="btn soft" type="button" data-sheet="close">Cancel</button><button class="btn" type="button" data-sheet="save">Save</button></div></div>`,
    async action => {
      const err = document.getElementById("shopMapErr"); err.hidden = true;
      if (action !== "save") return;
      const mappings = [...document.querySelectorAll("[data-shop-row]")].map(tr => {
        const x = p.products[Number(tr.dataset.shopRow)], coffee = tr.querySelector("[data-map-coffee]").value, pack = tr.querySelector("[data-map-pack]").value;
        if (!coffee) return { product: x.product, pack: "ignore" };
        return { product: x.product, coffee: coffee === "other" ? null : coffee, title: coffee === "other" ? tr.querySelector("[data-map-title]").value : undefined,
          pack, grams: pack === "other" ? Number(tr.querySelector("[data-map-grams]").value) : undefined };
      });
      try { await api("PUT", root + "/products", { mappings }); closeSheet(); toast("Products saved"); await rerender(); }
      catch (error) { err.textContent = error.message; err.hidden = false; }
    });
    draw();
    const sheet = document.getElementById("sheet");
    sheet?.addEventListener("change", e => {
      if (e.target.id === "shopShowAll") { showAll = e.target.checked; draw(); return; }
      const tr = e.target.closest?.("[data-shop-row]"); if (!tr) return;
      if (e.target.matches("[data-map-coffee]") && e.target.value === "other") {
        const product = p.products[Number(tr.dataset.shopRow)].product, title = tr.querySelector("[data-map-title]"), pack = pastPack(product);
        if (!title.value.trim()) title.value = pastName(product);
        if (pack) tr.querySelector("[data-map-pack]").value = pack;
      }
      tr.querySelector("[data-map-title]").hidden = tr.querySelector("[data-map-coffee]").value !== "other";
      tr.querySelector("[data-map-grams]").hidden = tr.querySelector("[data-map-pack]").value !== "other";
      tr.querySelector("[data-map-pack]").disabled = !tr.querySelector("[data-map-coffee]").value;
    });
  }

  async function act(name, id) {
    if (name === "wh-ins-shop-period" && PERIODS.some(([p]) => p === id)) { pick.period = id; remember(); await rerender(); }
    if (name === "wh-ins-shop-compare" && COMPARES.some(([c]) => c === id)) { pick.compare = id; remember(); await rerender(); }
    if (name === "wh-ins-shop-custom") {
      const from = document.getElementById("shopFrom")?.value, to = document.getElementById("shopTo")?.value;
      if (!from || !to || from > to) { toast("Choose a start date before the end date."); return; }
      pick = { ...pick, period: "custom", from, to }; remember(); await rerender();
    }
    if (name === "wh-ins-shop-cats-all") { pick.hidden = []; pick.only = null; remember(); await rerender(); }
    // Tap a category to see just it; tap it again (or All categories) to see everything.
    if (name === "wh-ins-shop-cat" && id) { pick.only = pick.only === id ? null : id; pick.hidden = []; remember(); await rerender(); }
    if (name === "wh-ins-shop-settings") { settingsOpen = !settingsOpen; await rerender(); }
    if (name === "wh-ins-shop-products") await openProducts();
    if (name === "wh-ins-shop-role") {
      const [uuid, role] = String(id).split(":");
      try { await api("PUT", `${root}/sites/${encodeURIComponent(uuid)}`, { role }); toast("Saved"); } catch (error) { toast(error.message); }
      await rerender();
    }
    if (name === "wh-ins-shop-sync" && !syncing) {
      syncing = true; await rerender();
      try { const r = await api("POST", root + "/sync", {}); toast(r.error || `Read ${r.days} ${r.days === 1 ? "day" : "days"} from Zettle`); }
      catch (error) { toast(error.message); }
      finally { syncing = false; await rerender(); }
    }
  }
  return { view, act };
}
