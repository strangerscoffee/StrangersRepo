// The admin section (admin.staffstrangerscoffee.com; /admin on the diary's address in local dev): an overview of
// the Kitchen Diary and the Rota, people, sites, activity, security, backups and exports. Admins only: the Worker
// refuses everyone else. Talks to /api/admin/* (src/adminView.ts, src/admin.ts) and /api/rota/* with fetch.
(() => {
  "use strict";
  // Shared with the diary and the rota (public/shared/core.js). Pages use html`` below.
  const { $, goSignIn, signOut, monday, londonToday } = SC;

  /* ---------- safe HTML: every ${value} is escaped unless it's itself html`` or an icon ---------- */
  const RAW = Symbol.for("sc.html"); // Shared with /shared/parts.js.
  const raw = (s) => ({ [RAW]: String(s) });
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const part = (v) => (v == null || v === false ? "" : Array.isArray(v) ? v.map(part).join("") : typeof v === "object" && RAW in v ? v[RAW] : esc(v));
  const html = (strings, ...vals) => raw(strings.reduce((out, s, i) => out + s + (i < vals.length ? part(vals[i]) : ""), ""));
  const put = (el, t) => { el.innerHTML = t[RAW]; };

  const P = {
    wallet: '<path d="M20 9V7H5a2 2 0 0 1 0-4h12v4M3 5v13a2 2 0 0 0 2 2h15v-5m1-5h-4a2.5 2.5 0 0 0 0 5h4z"/>',
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    moon: '<path d="M20.7 14a9 9 0 0 1-10.8-11 9.1 9.1 0 1 0 10.8 11Z"/>',
    bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21a3 3 0 0 0 4 0"/>',
    team: '<rect x="4" y="5" width="16" height="16" rx="2"/><path d="M9 3v4m6-4v4M7 20a5 4 0 0 1 10 0"/><circle cx="12" cy="12" r="2.6"/>',
    sidebar: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16m7-11-3 3 3 3"/>',
    star: '<path d="m12 2 3 6.4 7 .9-5.1 5 1.3 7L12 18l-6.2 3.3 1.3-7-5.1-5 7-.9Z"/>',
    shop: '<path d="M4 11v9h16v-9M5 4h14l3 6a3.3 3.3 0 0 1-6.7 0 3.3 3.3 0 0 1-6.6 0A3.3 3.3 0 0 1 2 10l3-6Zm4 16v-5h5v5"/>',
    release: '<path d="M5 4v12a4 4 0 0 0 4 4h6M5 12h6a6 6 0 0 0 6-6V4"/><circle cx="5" cy="4" r="2"/><circle cx="17" cy="4" r="2"/><circle cx="17" cy="20" r="2"/>',
    parcel: '<path d="m3 7 9-5 9 5v10l-9 5-9-5V7Zm0 0 9 5 9-5m-9 5v10M7.5 4.5l9 5v4"/>',
    chart: '<path d="M4 20V9m8 11V4m8 16v-7"/>',
    grid: '<rect x="4" y="4" width="7" height="7" rx="2"/><rect x="13" y="4" width="7" height="7" rx="2"/><rect x="4" y="13" width="7" height="7" rx="2"/><rect x="13" y="13" width="7" height="7" rx="2"/>',
    people: '<circle cx="9" cy="8" r="3.5"/><path d="M3 20c.8-3.5 3.2-5.5 6-5.5s5.2 2 6 5.5"/><circle cx="17" cy="9" r="2.5"/><path d="M16 14.6c2.4.3 4.2 2 5 5"/>',
    house: '<path d="M4 20V9l8-5 8 5v11"/><path d="M9 20v-6h6v6"/>',
    roasting: '<path d="M12 2c.8 4.6-2.2 6-2.2 9-1.5-.6-2.4-1.9-2.8-3.7C5.1 9.4 4 11.7 4 14a8 8 0 0 0 16 0c0-5.1-3.9-9.9-8-12Z"/><path d="M8.8 18.5c0-2.1 2.2-3.3 3.2-5.5 1 2.2 3.2 3.4 3.2 5.5a3.2 3.2 0 0 1-6.4 0Z"/>',
    pulse: '<path d="M4 12h4l3-7 4 14 3-7h2"/>',
    heart: '<path d="M14 14.76V5a2 2 0 0 0-4 0v9.76a4 4 0 1 0 4 0z"/><path d="M12 9v7"/>',
    shield: '<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/>',
    db: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3"/>',
    cal: '<rect x="4" y="5" width="16" height="15" rx="3"/><path d="M4 10h16M9 3v4M15 3v4"/>',
    clock: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
    more: '<circle cx="6" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="18" cy="12" r="1.3"/>',
    coffee: '<path d="M5 8h12v7a6 6 0 0 1-12 0V8ZM17 9h2a3 3 0 0 1 0 6h-2M3 22h17M8 2v3M13 2v3"/>',
    bag: '<path d="M5 8h14l1 13H4L5 8Z"/><path d="M9 10V6a3 3 0 0 1 6 0v4"/>',
    external: '<path d="M13 5h6v6m0-6-8 8M10 5H7a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14-4l-2 2m0-5v5h5m-5 4a8 8 0 0 0 14 4l2-2m0 5v-5h-5"/>',
    lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
    user: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c.9-3.8 3.8-6 7-6s6.1 2.2 7 6"/>',
    warn: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17v.5"/>',
    ok: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    chev: '<path d="M9 6l6 6-6 6"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>',
    dl: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
    mail: '<rect x="3.5" y="5.5" width="17" height="13" rx="2.5"/><path d="M4.5 7.5l7.5 6 7.5-6"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 7l2 2"/>',
    out: '<path d="M10 5H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h4M15 8l4 4-4 4M19 12H9"/>',
    pen: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    doc: '<path d="M6 3h8l4 4v14H6zM14 3v5h4M9 12h6M9 16h6"/>',
    tune: '<path d="M4 6h9m4 0h3M4 12h3m4 0h9M4 18h9m4 0h3"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="15" cy="18" r="2"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  };
  const svg = (k) => raw(`<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${P[k]}</svg>`);
  const keyboardHint = $("#desktopFindPage kbd");
  if (keyboardHint && /Mac|iPhone|iPad/.test(navigator.userAgentData?.platform || navigator.platform)) keyboardHint.dataset.shortcut = "⌘ K";
  document.querySelectorAll("[data-icon]").forEach((e) => { e.innerHTML = svg(e.dataset.icon)[RAW]; });

  /* ---------- data ---------- */
  // One in-memory representation, usable only after the server has verified this Admin and
  // the entire result again. A tab suspension also invalidates reads still awaiting their body.
  let overviewSnapshot, overviewGeneration = 0;
  addEventListener("sc:session-locked", () => { overviewSnapshot = undefined; overviewGeneration++; });
  async function readOverview(signal) {
    const path = pageReadPaths.overview;
    const generation = overviewGeneration;
    const prior = overviewSnapshot;
    const headers = prior ? { "If-None-Match": prior.tag } : {};
    let response;
    try { response = await fetch(path, { cache: "no-store", headers, signal }); }
    catch { throw new Error("Couldn't reach the site. Check your connection."); }
    signal.throwIfAborted();
    if (response.status === 401) { goSignIn(location.pathname + location.hash); throw new Error("Signed out."); }
    const tag = response.headers.get("ETag");
    if (response.status === 304) {
      const at = Number(response.headers.get("X-Strangers-As-Of"));
      if (prior && prior === overviewSnapshot && tag === prior.tag && Number.isSafeInteger(at) && at > 0) {
        return { ...prior.data, daily: { ...prior.data.daily, asOf: at } };
      }
      // Re-prove content on a changed lifecycle or an incomplete response. Never interpret
      // missing evidence as an empty queue.
      return api("GET", path, undefined, signal);
    }
    if (!response.ok) throw new Error((await response.json().catch(() => null))?.message || "Couldn't load the overview.");
    const data = await response.json();
    signal.throwIfAborted();
    if (generation !== overviewGeneration) return api("GET", path, undefined, signal);
    overviewSnapshot = tag && data?.daily ? { tag, data } : undefined;
    return data;
  }
  async function api(method, path, body, signal) {
    let r;
    try {
      r = await fetch(path, { method, signal, redirect: "manual", headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
    } catch (e) { throw new Error("Couldn't reach the site. Check your connection."); }
    if (r.status === 401) { goSignIn(location.pathname + location.hash); throw new Error("Signed out."); }
    const j = await SC.apiBody(r, method);
    if (!r.ok) throw Object.assign(new Error(j.message || "Something went wrong. Try again."), { status: r.status, code: j.code });
    return j;
  }

  const SITES = [["roastery", "Roastery"], ["cafe", "Cafe"], ["asg", "ASG"], ["factory", "Factory"]];
  const ROTA_SITES = [...SITES, ["office", "Office"]];
  const siteName = (id) => (ROTA_SITES.find((s) => s[0] === id) || [id, id])[1];
  const DAYS = [["mon", "Mo", "Monday"], ["tue", "Tu", "Tuesday"], ["wed", "We", "Wednesday"], ["thu", "Th", "Thursday"], ["fri", "Fr", "Friday"], ["sat", "Sa", "Saturday"], ["sun", "Su", "Sunday"]];
  const TOPIC_NAMES = { hygiene: "Hygiene", cross: "Cross-contamination", cleaning: "Cleaning", chilling: "Chilling", cooking: "Cooking", allergens: "Allergens", diary: "Opening & closing", l2: "Level 2" };
  const ROLE = { admin: "Admin", manager: "Manager", staff: "Staff" };
  const S = { me: null, links: { diary: "/", rota: "/rota/", admin: "/" }, staffOrdersUrl: "/orders", page: "overview", open: null, filter: "all", q: "", feed: "all", fq: "", activityFrom: "", activityTo: "", locked: 0, sickNew: 0, extraPending: 0, attention: 0, invoiceAttention: 0 };

  const ini = (n) => String(n || "").split(/\s+/).filter(Boolean).map((p) => p[0]).join("").slice(0, 2).toUpperCase();
  const LON = { timeZone: "Europe/London" };
  // Cache the formatters, never a timestamp or a user’s records.
  const stamp = (options, locale = "en-GB") => {
    const format = new Intl.DateTimeFormat(locale,options);
    return value => {
      const time = new Date(value);
      return Number.isFinite(time.getTime()) ? format.format(time) : "Date unavailable";
    };
  };
  const dayKey = stamp({...LON,year:"numeric",month:"2-digit",day:"2-digit"},"en-CA");
  const hm = stamp({...LON,hour:"2-digit",minute:"2-digit"});
  const dmy = stamp({...LON,weekday:"short",day:"numeric",month:"short"});
  const activityDay = stamp({...LON,weekday:"long",day:"numeric",month:"long",year:"numeric"});
  const isoLabel = stamp({weekday:"short",day:"numeric",month:"short",timeZone:"UTC"});
  const isoShort = d => isoLabel(d + "T00:00:00Z");
  function when(ms) {
    if (!ms) return "never";
    const k = dayKey(ms), today = dayKey(Date.now()), yest = SC.addDays(today, -1);
    return k === today ? `today ${hm(ms)}` : k === yest ? `yesterday ${hm(ms)}` : dmy(ms);
  }
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
  const hrs = (n) => `${Math.round(n * 10) / 10}h`;
  const meter = (pct, cls = "") => html`<span class="meter ${cls}" role="img" aria-label="${Math.round(pct)}%"><i style="width:${Math.max(0, Math.min(100, pct))}%"></i></span>`;
  const kv = (k, v) => html`<div class="kv"><span>${k}</span><span>${v}</span></div>`;
  // Where someone works: their primary site first, then the others they can also work at.
  const worksAt = (r) => r.primarySite ? [siteName(r.primarySite) + " (primary)", ...r.sites.map(siteName)].join(", ") : r.sites.length ? r.sites.map(siteName).join(", ") : "Any site";
  const dmyIso = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const rolePill = (r) => html`<span class="pill ${r === "admin" ? "acc" : r === "manager" ? "ok" : ""}">${ROLE[r] || r}</span>`;
  const head = (title, sub, action) => html`<div class="pagehead"><h1>${title}</h1>${action || raw("<span></span>")}${sub ? html`<p>${sub}</p>` : ""}</div>`;
  const contract = (r) => (r.contractMin != null && r.contractMax != null ? (r.contractMin === r.contractMax ? `${r.contractMax}h a week` : `${r.contractMin}–${r.contractMax}h a week`) : r.contractMax != null ? `up to ${r.contractMax}h a week` : r.contractMin != null ? `at least ${r.contractMin}h a week` : "None set");

  /* ---------- toasts and sheets ---------- */
  const toast = SC.makeToast(3200);
  const sheet = $("#sheet"), scrim = $("#scrim");
  const sheetBackground = [$(".app"), $("#tabBar")];
  let sheetDone = null, lastFocus = null, sheetVersion = 0;
  function openSheet(content, onAct, opener = document.activeElement) {
    inboxPrivacy?.disconnect();
    sheetVersion++;
    const replacing = !scrim.hidden;
    if (!replacing) lastFocus = opener;
    put(sheet, content);
    sheetDone = onAct || null;
    scrim.hidden = false;
    for (const root of sheetBackground) root.inert = true;
    sheet.scrollTop = 0;
    const heading = sheet.querySelector("#sheetTitle");
    if (heading) heading.tabIndex = -1;
    (heading || sheet).focus({ preventScroll: true });
    if (replacing) SC.reveal(sheet, { offset: 0 });
  }
  function closeSheet() {
    window.SCWholesalePacking?.dismissConfirmation();
    if (scrim.hidden) return;
    inboxPrivacy?.disconnect();
    bellRequest?.abort();
    bellRequest = undefined;
    const findingPage = !!sheet.querySelector(".admin-page-finder");
    if (findingPage) { disposeSearch?.(); disposeSearch = undefined; }
    scrim.hidden = true;
    sheet.replaceChildren();
    sheetDone = null;
    for (const root of sheetBackground) root.inert = false;
    let opener = lastFocus?.id === "wSection" ? $("#wSection") : lastFocus;
    if (["meBtn", "whoBtn"].includes(opener?.id) && !opener.getClientRects().length) {
      opener = desktopNav.matches ? $("#whoBtn") : $("#adminMenu");
    }
    if (opener?.id && !opener.isConnected) opener = document.getElementById(opener.id);
    if (findingPage && (!opener?.isConnected || opener === document.body || !opener.getClientRects().length)) {
      opener = $(desktopNav.matches ? ($(".app").classList.contains("sidebar-hidden") ? "#focusFindPage" : "#desktopFindPage") : "#mobileFindPage");
    }
    if (opener?.matches(".activity-open") && S.page === "activity" && !opener.getClientRects().length) {
      const id = CSS.escape(opener.dataset.id);
      const controls = document.querySelectorAll(`.activity-event :is(.activity-open,.activity-view)[data-id="${id}"]`);
      opener = [...controls].find(control => control.getClientRects().length) || $("#fq");
      if (opener?.matches(".activity-view")) selectActivity(opener);
    }
    lastFocus = null;
    if (S.me) (opener?.isConnected && opener.getClientRects().length ? opener : $("#main")).focus({ preventScroll: true });
  }
  // Keep short action menus anchored without changing the register or its scroll position.
  const openMenu = () => document.querySelector('details[data-admin-dropdown][open]');
  function placeMenu(menu) {
    if (!menu?.open) return;
    const panel = menu.querySelector(':scope > div');
    const bounds = menu.closest('section, .crm-directory')?.getBoundingClientRect();
    if (!panel || !bounds) return;
    const rect = menu.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom - 100;
    const above = rect.top - 80;
    panel.style.maxWidth = Math.max(0, bounds.width - 24) + 'px';
    panel.style.right = Math.min(0, rect.right - bounds.left - 12 - panel.offsetWidth) + 'px';
    const flip = below < panel.scrollHeight + 8 && above > below;
    panel.classList.toggle('above', flip);
    panel.style.maxHeight = Math.max(96, flip ? above : below) + 'px';
  }
  document.addEventListener('toggle', event => {
    if (event.target.matches?.('details[data-admin-dropdown]')) placeMenu(event.target);
  }, true);
  window.addEventListener('resize', () => placeMenu(openMenu()));
  function dismissMenu(event) {
    const menu = openMenu();
    if (menu && !menu.contains(event.target)) menu.open = false;
  }
  document.addEventListener('pointerdown', dismissMenu);
  document.addEventListener('focusin', dismissMenu);
  document.addEventListener('click', event => {
    const action = event.target.closest?.('details[data-admin-dropdown] :is(a[href],button)');
    if (action) action.closest('details').open = false;
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
    const menu = openMenu();
    if (menu) {
      event.preventDefault();
      menu.open = false;
      menu.querySelector('summary')?.focus({preventScroll:true});
    }
  });
  scrim.addEventListener("click", (e) => { if (e.target === scrim) closeSheet(); });
  document.addEventListener("keydown", (e) => {
    if (scrim.hidden || e.defaultPrevented || e.target.closest?.("dialog[open]")) return;
    if (e.key === "Escape") { e.preventDefault(); closeSheet(); return; }
    if (e.key !== "Tab") return;
    const stops = [...sheet.querySelectorAll("button,a[href],input,select,textarea,summary,[tabindex]")].filter(
      (el) => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length &&
        getComputedStyle(el).visibility === "visible" && !el.closest("[inert]") &&
        (!el.closest("details:not([open])") || !!el.closest("summary")),
    );
    const first = stops[0], last = stops.at(-1), active = document.activeElement;
    const edge = e.shiftKey ? first : last;
    const pastEdge = edge && active && (active.compareDocumentPosition(edge) & (e.shiftKey ? Node.DOCUMENT_POSITION_FOLLOWING : Node.DOCUMENT_POSITION_PRECEDING));
    if (!edge || !sheet.contains(active) || active === edge || pastEdge) {
      e.preventDefault();
      ((e.shiftKey ? last : first) || sheet).focus();
    }
  });
  sheet.addEventListener("click", (e) => {
    const create = e.target.closest(".admin-create a");
    if (create && e.button === 0 && !e.defaultPrevented && !e.metaKey && !e.altKey && !e.shiftKey && !e.ctrlKey) {
      // Reuse the visible workspace action to preserve its filters and selection.
      const action = create.hash === "#crm/customers/new" ? $("#main [data-crm-add-customer]") :
        create.hash === "#wholesale/orders/new" ? $('#main [data-act="wh-new-order"]') : null;
      if (action?.getClientRects().length && !action.disabled && $("#main").getAttribute("aria-busy") !== "true") {
        e.preventDefault();
        closeSheet();
        action.click();
        return;
      }
    }
    const b = e.target.closest("[data-sheet]");
    if (!b) return;
    if (b.dataset.sheet === "close") { closeSheet(); return; }
    if (b.dataset.sheet === "reload-admin") { location.reload(); return; }
    if (sheetDone) once(b, () => sheetDone(b.dataset.sheet, b));
  });
  sheet.addEventListener("submit", (e) => { e.preventDefault(); if (sheetDone) once(e.target, () => sheetDone("submit", e.target)); });
  // While a sheet's action is running, a second tap (or Enter) does nothing, so nothing is sent twice.
  async function once(owner, fn) {
    if (owner.dataset.busy) return;
    owner.dataset.busy = "1";
    const btns = [...(owner.matches("form") ? owner.querySelectorAll("button[type=submit]") : [owner])];
    btns.forEach((x) => { x.disabled = true; });
    try { await fn(); } finally { delete owner.dataset.busy; btns.forEach((x) => { if (x.isConnected) x.disabled = false; }); }
  }

  /** Asks before doing something that can't be undone. Resolves true when confirmed. */
  function confirmSheet({ title, text, confirm, danger, content }) {
    return new Promise((resolve) => {
      openSheet(html`<h2 id="sheetTitle">${title}</h2><p>${text}</p>
        <div class="row"><button class="btn soft" type="button" data-sheet="close">Cancel</button><button class="btn ${danger ? "solidbad" : ""}" type="button" data-sheet="ok">${confirm}</button></div>`,
      (act) => { if (act === "ok") { closeSheet(); resolve(true); } });
      if (content) sheet.querySelector(".row").before(content);
      const obs = new MutationObserver(() => { if ($("#scrim").hidden) { obs.disconnect(); resolve(false); } });
      obs.observe($("#scrim"), { attributes: true, attributeFilter: ["hidden"] });
    });
  }
  /** Shows a temporary password once, with the username, to pass on. */
  function showPassword(name, username, password) {
    openSheet(html`<h2 id="sheetTitle">Temporary password for ${name}</h2>
      <p>Give these to ${name}. They sign in with them and then choose their own password. This is the only time the password is shown.</p>
      <div class="secret"><span>Username</span><b>${username}</b></div>
      <div class="secret"><span>Temporary password</span><b id="pwText">${password}</b></div>
      <div class="row"><button class="btn soft" type="button" data-sheet="copy">${svg("copy")}Copy both</button><button class="btn" type="button" data-sheet="close">Done</button></div>`,
    async (act) => {
      if (act !== "copy") return;
      try { await navigator.clipboard.writeText(`Username: ${username}\nTemporary password: ${password}`); toast("Copied"); }
      catch (e) { const r = document.createRange(); r.selectNodeContents($("#pwText")); getSelection().removeAllRanges(); getSelection().addRange(r); }
    });
  }

  /* ---------- navigation ---------- */
  const NAV_GROUPS = [
    ["Work", [["overview", "Overview", "grid"], ["wholesale", "Wholesale", "coffee"], ["roasting", "Roasting Hub", "roasting"], ["consumer", "Consumer (Preview)", "bag"], ["crm", "Customers", "shop"], ["payment-hub", "Payment Hub", "doc"]]],
    ["Team and sites", [["people", "People", "people"], ["sickness", "Sickness", "heart"]]],
    ["System", [["reliability", "Reliability and deployment", "release"], ["system-health", "System health", "shield"], ["activity", "Activity", "pulse"], ["settings", "Settings", "tune"]]],
  ];
  const TABS = [["overview", "Today", "grid"], ["crm", "Customers", "people"], ["wholesale", "Orders", "parcel"], ["roasting", "Roastery", "coffee"], ["schedule", "People", "team"]];
  const PAGE_LABELS = new Map([...NAV_GROUPS.flatMap(([, items]) => items), ...TABS, ["people","Team"], ["more","More"], ["parts","Shared parts"]].map(([id, title]) => [id, title]));
  const activeTab = () => {
    if (S.page === "payment-hub") return paymentHubRoute?.view === "reconciliation" &&
      new URLSearchParams(paymentHubRoute.query).get("tool") === "payroll" ? "schedule" : "crm";
    if (S.page === "people" || S.page === "sickness") return "schedule";
    if (S.page === "consumer" && /^#consumer\/orders(?:\?|$)/.test(location.hash)) return "wholesale";
    return S.page;
  };
  const formerPages = new Map([["sites","sites"], ["security","security"], ["data","data"]]);
  const desktopNav = matchMedia("(min-width:1024px)");
  const splitPeople = matchMedia("(min-width:1150px)");
  const wideWholesaleOrders = matchMedia("(min-width:1340px)");
  let wholesaleExpanded = false;
  let customerSidebar, customersExpanded = true;
  const navMarkup = new WeakMap();
  // Focus mode belongs to the current page. Keep forms, filters and scroll
  // positions in the DOM, and always restore the menu on a section change.
  function setSidebar(visible) {
    const toggle = $("#sidebarToggle");
    if (!toggle) return;
    $(".app").classList.toggle("sidebar-hidden", !visible);
    toggle.setAttribute("aria-expanded", String(visible));
    toggle.title = visible ? "Hide sidebar" : "Show sidebar";
    toggle.setAttribute("aria-label", toggle.title);
    if (visible) revealNavigation();
  }
  function revealNavigation() {
    if (!desktopNav.matches || !S.me) return;
    const scroll = $(".side-scroll");
    const pane = getComputedStyle(scroll).overflowY === "visible" ? $(".side") : scroll;
    const active = $("#sideNav [aria-current=page]") || $("#sideNav [aria-current=location]") || $("#sideNav .is-current");
    if (!active || !pane.clientHeight) return;
    const bounds = pane.getBoundingClientRect(), row = active.getBoundingClientRect();
    if (row.top < bounds.top + 18) pane.scrollTop -= bounds.top - row.top + 18;
    else if (row.bottom > bounds.bottom - 18) pane.scrollTop += row.bottom - bounds.bottom + 18;
  }
  // Signal additional links only at edges that actually have hidden content.
  const sideScroll = $(".side-scroll");
  function updateSidebarEdges() {
    const {scrollTop, clientHeight, scrollHeight} = sideScroll;
    sideScroll.classList.toggle("has-before", scrollTop > 1);
    sideScroll.classList.toggle("has-after", scrollHeight - clientHeight - scrollTop > 1);
  }
  const sideSize = new ResizeObserver(updateSidebarEdges);
  sideSize.observe(sideScroll);
  sideSize.observe($("#sideNav"));
  sideScroll.addEventListener("scroll", updateSidebarEdges, {passive:true});
  $("#sidebarToggle")?.addEventListener("click", () => setSidebar($(".app").classList.contains("sidebar-hidden")));
  const settingsDirectory = [
    ["Personal", [
      ["account", "My account", "user", "blue", "Sign-in details, password and passkeys", "login security credentials face id touch id"],
      ["display", "Display & privacy", "shield", "indigo", "Dashboard, theme, shortcuts and financial figures", "hide sales money balances screen privacy keyboard appearance dark light personalise"],
    ]],
    ["Team & locations", [
      ["sites", "Sites & schedules", "house", "green", "Diary setup, rota settings and site Slack connections", "café locations opening hours copy checks staffing slack alerts kitchen"],
      ["access", "Staff access", "people", "indigo", "Roles and access to wholesale orders", "permissions staff members employees manager accounts"],
      ["notifications", "Staff notifications", "mail", "blue", "Rota emails and Monday summaries", "resend email test digest reports managers weekly recipients"],
    ]],
    ["Consumer storefront", [
      ["checkout", "Storefront checkout", "bag", "green", "Order availability in the consumer preview", "shop pause resume accept retail test orders"],
      ["appearance", "Storefront appearance", "pen", "indigo", "The theme used across the consumer storefront", "site editor design brand colours colors website draft theme"],
      ["collection", "Café collection", "clock", "orange", "Pickup locations, hours and holiday dates", "cafe pickup schedule opening hours opening times christmas"],
    ]],
    ["Wholesale", [
      ["announcement", "Wholesale announcement", "doc", "orange", "The notice on the wholesale ordering page", "banner announcements message closure christmas dates"],
      ["order-alerts", "Wholesale notifications", "mail", "blue", "Order emails, customer confirmations and Slack", "notifications slack dispatch order emails recipients delivery health"],
      ["roasting", "Roast planning", "coffee", "orange", "Batch size, roasted yield and sales history cut-off", "roastery roast plan insights green coffee weight QuickBooks history cutoff"],
      ["invoices", "Invoice settings", "doc", "indigo", "Invoice details, VAT, numbering and automation", "tax issuer invoicing payment terms quickbooks numbering auto email dispatch"],
      ["quickbooks", "QuickBooks", "db", "green", "Accounting connection, environment and mappings", "oauth app credentials sandbox live accounting credentials Intuit"],
    ]],
    ["Delivery", [
      ["royal-mail", "Royal Mail", "bag", "orange", "Postage booking, credentials and parcel tracking", "click drop account api label shipping carrier collection"],
      ["carrier-checks", "Carrier setup checks", "ok", "green", "Connection checks and delivery evidence", "royal mail test diagnostics tracking setup references"],
      ["bike-courier", "Bike courier", "external", "green", "WhatsApp connection, courier details and templates", "local delivery meta phone sender collection hours"],
    ]],
    ["Customer relationships", [
      ["crm", "Customers", "people", "indigo", "Customer sources, channels and contact permissions", "crm settings email sms rcs whatsapp mobile push campaigns toggles switches marketing"],
    ]],
    ["System", [
      ["security", "Security", "lock", "orange", "Sign-ins, account lockouts and sessions", "reset pins sign everyone out protections"],
      ["data", "Backups & exports", "db", "blue", "Backups and operating records", "csv shifts records archive export database"],
      ["about", "About Strangers", "coffee", "indigo", "Admin version and build information", "release software version number build id Strangers Coffee"],
    ]],
  ];
  // A preview offers the most useful next pages without loading their data.
  // Keep the hints separate from the ranked search text.
  const pageHints = {
    overview: ["Today’s priorities, approvals and dispatch queues", "wholesale/orders/dispatch", "roasting", "payment-hub/invoices"],
    roasting: ["Roast plans, stock and batch records", "wholesale/catalogue", "wholesale/custom", "wholesale/insights"],
    consumer: ["Storefront, products and online orders", "consumer/orders", "consumer/products", "consumer/editor"],
    crm: ["Customer priorities and recent activity", "crm/customers", "crm/followups", "crm/intelligence"],
    "crm/customers": ["Customer directory, contacts and orders", "crm", "crm/followups", "crm/intelligence"],
    "wholesale/orders/all": ["Wholesale orders, packing and dispatch", "wholesale/orders/packing", "wholesale/orders/dispatch", "wholesale/orders/postal", "consumer/orders", "wholesale/orders/history"],
    "wholesale/orders/postal": ["Postal stages and Royal Mail dispatch", "wholesale/orders/handover", "wholesale/royal-mail/labels", "wholesale/royal-mail/tracking", "wholesale/royal-mail/attention"],
    schedule: ["Weekly rota, leave and training", "rota", "people", "schedule/leave-admin", "schedule/requests", "schedule/training", "sickness", "payment-hub/reconciliation?tool=payroll"],
    "payment-hub": ["Receipts, invoices and reconciliation", "payment-hub/payments", "payment-hub/invoices", "payment-hub/reconciliation", "payment-hub/reconciliation?tool=payroll"],
    people: ["Staff accounts, roles and access", "schedule/training", "sickness", "settings/access", "settings/security"],
    sickness: ["Staff absences and return to work", "people"],
    reliability: ["Releases, scheduled jobs and checks", "system-health", "activity"],
    "system-health": ["Services, connections and recovery", "reliability", "activity"],
    activity: ["Changes, sign-ins and errors", "system-health", "settings/security"],
    settings: ["Personal preferences, sites and integrations", "settings/account", "settings/display", "settings/sites", "settings/about"],
  };
  // Match the five primary links first while preserving the original URLs and vocabulary.
  const hubSearch = {
    overview: ["overview","dashboard home overview priorities tasks"],
    crm: ["crm/customers","directory crm customer accounts contacts"],
    wholesale: ["wholesale/orders/all","wholesale dispatch fulfilment fulfillment packing shipping"],
    roasting: ["roasting","roasting hub production roaster green coffee stock roast plan demand schedule lots traceability batches purchasing"],
    schedule: ["schedule","weekly rota shifts cover team staff absence leave holiday requests"]
  };
  const reports = [
    ["crm/intelligence", "Customer intelligence", "chart", "customer insights"],
    ["wholesale/insights", "Wholesale insights", "coffee", "dispatch roast plan forecast sales drivers"],
    ["wholesale/insights/shops", "Shop sales", "shop", "zettle"],
    ["payment-hub/reconciliation?tool=sales", "Sales reports", "chart"],
    ["payment-hub/reconciliation", "Reconciliation", "wallet", "reconcile"],
    ["payment-hub/reconciliation?tool=quickbooks", "QuickBooks activity", "db"],
    ["payment-hub/reconciliation?tool=payroll", "Payroll review", "clock"],
    ["activity", "Audit history", "pulse"],
  ];
  const searchHomePages = new Set([...TABS.map(([tab]) => hubSearch[tab][0]), "settings"]);
  const destinations = [
    ...TABS.map(([tab,title,icon]) => ({id:hubSearch[tab][0],title,icon,group:"Work",alias:tab,keywords:hubSearch[tab][1]})),
    {id:"crm", title:"Customer overview", group:"Customers", icon:"shop", keywords:"today crm priorities"},
    {id:"crm/followups",title:"Follow-ups",group:"Customers",icon:"cal",keywords:"crm followups tasks follow up"},
    {id:"crm/customers/tools",title:"Wholesale customer tools",group:"Customers",icon:"people",keywords:"import invites"},
    ...[["activity","Customer activity","pulse"],["health","Data health","db"],["segments","Segments","people","campaign audiences"],
      ["drafts","Drafts","pen","campaigns"],["messages","Messages","mail","campaigns"]]
      .map(([id,title,icon,keywords]) => ({id:"crm/"+id,title,icon,group:"Customers",keywords})),
    ...NAV_GROUPS.flatMap(([group, items]) => items.filter(([id]) => !Object.hasOwn(hubSearch,id))
      .map(([id, title, icon]) => ({id, title:PAGE_LABELS.get(id) || title, icon, group, keywords:id === "activity" ? "audit history" : ""}))),
    ...[["payments", "Receipts", "dl"], ["invoices", "Invoices", "doc"],
      ["invoices?tool=accounts", "Billing accounts", "people"], ["invoices?tool=tabs", "Customer tabs", "doc"]]
      .map(([id, title, icon]) => ({ id: "payment-hub/" + id, title, icon, group: "Payment Hub" })),
    ...reports.filter(([id]) => id !== "activity").map(([id,title,icon,keywords]) => ({id,title,icon,keywords,group:"Reports"})),
    ...[["orders/packing", "Packing queue", "bag"], ["orders/dispatch", "Dispatch queue", "bag"],
      ["orders/postal", "Royal Mail", "parcel"], ["orders/handover", "Daily handover", "parcel"],
      ["orders/history", "Order history", "doc"], ["royal-mail/tracking", "Royal Mail tracking", "parcel"],
      ["royal-mail/labels", "Shipping labels", "doc"], ["royal-mail/attention", "Delivery issues", "warn"],
      ["catalogue", "Coffee catalogue", "coffee"], ["custom", "Custom coffees", "pen"]]
      .map(([id, title, icon]) => ({ id: "wholesale/" + id, title, icon, group: "Wholesale" })),
    ...[["editor", "Site editor", "pen"], ["products", "Products", "bag"],
      ["support", "Shop support", "mail"], ["diagnostics", "Checkout diagnostics", "pulse"]]
      .map(([id,title,icon]) => ({id:"consumer/"+id,title,icon,group:"Consumer (Preview)",keywords:"retail shop storefront"})),
    ...[["leave-admin", "Leave management", "cal", "holiday time off absence requests"],
      ["requests", "Shift requests", "clock", "cover review approvals"],
      ["hours", "Hours", "clock", "actual time worked timesheets"],
      ["settings", "Rota settings", "tune", "sites opening hours minimum cover"],
      ["training", "Training", "people", "team staff records"]]
      .map(([id,title,icon,keywords]) => ({id:"schedule/"+id,title,icon,group:"People",keywords})),
  ];
  const searchScopes = [["all","All"], ["orders","Orders"], ["money","Money"], ["people","People"], ["customers","Customers"], ["roastery","Roastery"], ["pages","Pages"]];
  const searchShortcuts = [
    ["invoice ", "Invoice #", "Invoice reference", "money", "Enter an invoice reference."],
    ["payment ", "Payment #", "Payment reference", "money", "Enter a payment reference."],
    ["order ", "Order #", "Order reference", "orders", "Enter an order reference."],
    ["£", "£ Total", "Exact total", "money", "Enter an invoice or payment total, such as £125.50."],
  ];
  const searchStatuses = [
    ["Shifts","people",[["assigned","Assigned shifts"],["open-shift","Open shifts"],["published","Published rota"],["draft","Draft rota"]]],
    ["Orders","orders",[["to-pack","To pack"],["new","New"],["preparing","Preparing"],["ready","Ready"],["dispatched","Dispatched"],["completed","Completed (shop)"],["cancelled","Cancelled"]]],
    ["Invoices","money",[["open","Open"],["overdue","Overdue"],["settled","Settled"]]],
    ["Payments","money",[["applied","Applied"],["unapplied","Unapplied"],["refresh","Awaiting QuickBooks refresh"]]],
    ["Payments & invoices","money",[["review","In review"]]],
    ["Roastery","roastery",[["held","Batches on hold"],["released","Released batches"],["available","Lots in stock"],["empty","Empty lots"]]]
  ];
  const searchRanges = ["Today","Yesterday","Tomorrow","This week","Last week","Next week","This month","Last month","Next month","Last 7 days","Last 30 days"];
  const searchExamples = [
    ["Orders to pack","status:to-pack","orders","bag"],
    ["Overdue invoices","status:overdue","money","doc"],
    ["Batches on hold","status:held","roastery","roasting"],
    ["Open shifts","status:open-shift this week","people","cal"],
    ["Unapplied receipts","status:unapplied","money","wallet"],
    ["On shift today","status:assigned today","people","team"],
    ["This week’s rota","rota this week","people","cal"],
    ["Next week’s rota","rota next week","people","cal"],
    ["Ready to dispatch","status:ready","orders","bag"],
    ["Orders this week","this week","orders","cal"],
    ["In review","status:review","money","doc"],
    ["Released batches","status:released","roastery","roasting"],
    ["Lots in stock","status:available","roastery","bag"]
  ];
  const recordSources = {
    order:"Wholesale orders", shop:"Shop orders", parcel:"Parcels", person:"People", shift:"Shifts",
    business:"Customers", quickbooks:"QuickBooks customers", invoice:"Invoices", payment:"Payments",
    lot:"Roastery", coffee:"Roastery", batch:"Roastery", operation:"Operations"
  };
  const sourceNames = new Set(Object.values(recordSources));
  const searchMoney = query => query.includes("£") || /(?:^|\s)(?:min|max):/i.test(query);
  const moneyInput = value => {
    const raw = value.trim().replace(/^£\s*/,"");
    if (!raw) return value.trim() ? null : "";
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(raw)) return null;
    const [whole, frac = ""] = raw.replaceAll(",","").split(".");
    const amount = Number(whole) * 100 + Number(frac.padEnd(2,"0"));
    return Number.isSafeInteger(amount) ? amount : null;
  };
  const amountText = pence => pence == null || pence === "" ? "" : Math.floor(pence / 100) + "." + String(pence % 100).padStart(2,"0");
  const intentPrefix = {invoice:"invoice ",payment:"payment ",order:"order ",batch:"batch ",lot:"lot ",shift:"shifts "};
  // Recognise the same editable filter terms after Back, paste or keyboard entry.
  function readSearchFilters(query) {
    const filters = {status:"", range:"", from:"", to:"", min:"", max:""};
    let base = query.trim().replace(/\s+/g," ");
    if (!/^rota\b/i.test(base)) {
      base = base.replace(/(?:^| )(min|max): *£ *([\d,.]+)(?= |$)/ig, (term,key,value) => {
        if (moneyInput(value) === null) return term;
        filters[key.toLowerCase()] = value.replaceAll(",","");
        return "";
      }).replace(/(?:^| )status: *([a-z-]+)(?= |$)/i, (term,value) => {
        if (!searchStatuses.some(([, , list]) => list.some(([key]) => key === value.toLowerCase()))) return term;
        filters.status = value.toLowerCase();
        return "";
      }).replace(/(?:^| )(from|to|on): *(2\d{3}-\d\d-\d\d)(?= |$)/ig, (term,key,day) => {
        if (!searchDate(day)) return term;
        filters.range = "custom";
        if (key.toLowerCase() !== "to") filters.from = day;
        if (key.toLowerCase() !== "from") filters.to = day;
        return "";
      });
      if (!filters.range) base = base.replace(/(?:^| )(today|yesterday|tomorrow|(?:this|last|next) (?:week|month)|last (?:7|30) days)(?= |$)/i, (_,range) => {
        filters.range = range.toLowerCase();
        return "";
      });
    }
    return {...filters, base:base.trim()};
  }
  const searchKinds = {
    business: ["Customers", "house", "Open customer"],
    order: ["Orders", "coffee", "Open wholesale order"],
    shop: ["Orders", "bag", "Open shop order"],
    parcel: ["Orders", "bag", "Open wholesale order"],
    invoice: ["Money", "doc", "Open invoice"],
    payment: ["Money", "doc", "Open receipt"],
    shift: ["Shifts", "cal", "Open rota week"],
    person: ["People", "user", "Open staff profile"],
    operation: ["Pages", "cal", "Open page"],
    batch: ["Roastery", "roasting", "Open batch"],
    lot: ["Roastery", "bag", "Open green lot"],
    coffee: ["Roastery", "coffee", "Open coffee"],
    quickbooks: ["QuickBooks only", "db", "Open mapping settings"],
  };
  const safeRecordRoutes = {
    business: /^#crm\/customers\/(?:[\w.:-]|%3[aA])+(?:\?branch=[\w-]{1,80})?$/,
    order: /^#wholesale\/orders\?order=WS-[A-F0-9]{32}$/,
    shop: /^#consumer\/orders\?order=SC-[A-F0-9]{8}$/,
    parcel: /^#wholesale\/orders(?:\?order=WS-[A-F0-9]{32}|\/postal)$/,
    invoice: /^#payment-hub\/invoices\?invoice=\d+$/,
    payment: /^#payment-hub\/payments\?payment=[\w-]+(?:&realmId=\d+&env=production)?$/,
    shift: /^#schedule\/week\/2\d{3}-\d{2}-\d{2}$/,
    person: /^#people\?person=[\w-]+$/,
    operation: /^#(?:settings\/sites(?:\?site=[\w-]+)?|overview)$/,
    batch: /^#roasting\?batch=RH-\d{6}-[A-F0-9]{8}$/,
    lot: /^#roasting\?lot=[\w-]{16,64}$/,
    coffee: /^#roasting\?coffee=[a-z][a-z0-9-]{0,79}$/,
    quickbooks: /^#payment-hub\/invoices\?tool=(?:settings&section=mapping|account&customer=[\w-]+&branch=all)$/,
  };
  const searchMobile = matchMedia("(max-width:699px)");
  const searchBack = new Map();
  // A remembered query lives only in this tab. Discard totals even if Search is closed.
  new MutationObserver(() => {
    if (searchHidden()) for (const [key,state] of searchBack) {
      if (searchMoney(state.query)) searchBack.delete(key);
    }
  }).observe(document.documentElement,{attributeFilter:["data-hide-figures"]});
  // Only named page IDs are stored. Never persist a query, a record or a URL.
  const shortcutGroups = [
    ["Orders & customers", ["wholesale/orders/all","wholesale/orders/dispatch","wholesale/orders/postal","roasting","consumer/orders","wholesale/insights","crm/customers","crm/intelligence"]],
    ["Finance", ["payment-hub/payments","payment-hub/invoices","payment-hub/reconciliation","payment-hub/reconciliation?tool=payroll"]],
    ["Team & sites", ["schedule","rota","people","schedule/leave-admin","schedule/requests","schedule/hours","schedule/training","sickness","diary","settings/sites","settings/access"]],
    ["System", ["activity","system-health","reliability","settings"]]
  ];
  const shortcutIds = new Set(shortcutGroups.flatMap(([, ids]) => ids));
  const shortcutLimit = 4;
  const shortcutKey = () => "sc.admin.shortcuts." + S.me.id;
  function pinnedIds() {
    try {
      const ids = JSON.parse(localStorage.getItem(shortcutKey()));
      if (Array.isArray(ids)) return [...new Set(ids)].filter(id => shortcutIds.has(id)).slice(0, shortcutLimit);
    } catch {}
    return [];
  }
  function overviewShortcuts() {
    const pages = new Map(searchPages("", "pages", "").map(page => [page.id, page]));
    return { groups: shortcutGroups, pages, selected:pinnedIds(), limit:shortcutLimit };
  }
  try { if (localStorage.getItem("sc.admin.hideFigures") === "1") document.documentElement.setAttribute("data-hide-figures", ""); } catch {}
  const searchHidden = () => document.documentElement.hasAttribute("data-hide-figures");
  const searchWord = text => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const searchPrice = new Intl.NumberFormat("en-GB", { style:"currency", currency:"GBP" });
  let disposeSearch;

  function searchDate(text) {
    const query = text.trim().replace(/^rota(?:\s+|(?=[:#]))[:#\s]*/i, "");
    const british = /^(\d{1,2})([./-])(\d{1,2})\2(2\d{3})$/.exec(query);
    if (/^rota\s/i.test(text.trim()) && /^(today|yesterday|tomorrow|this week|last week|next week)$/i.test(query)) {
      const today = londonToday();
      return /week$/i.test(query) ? SC.addDays(monday(today), /^last/i.test(query) ? -7 : /^next/i.test(query) ? 7 : 0)
        : SC.addDays(today, /^yesterday/i.test(query) ? -1 : /^tomorrow/i.test(query) ? 1 : 0);
    }
    const written = /^(\d{1,2})\s+([a-z]+)\s+(2\d{3})$/.exec(query.toLowerCase());
    if (written) {
      const name = written[2] === "sept" ? "sep" : written[2];
      const month = "january february march april may june july august september october november december".split(" ")
        .findIndex(word => word === name || word.slice(0,3) === name) + 1;
      if (month) return searchDate(written[1] + "/" + month + "/" + written[3]);
    }
    const day = british ? [british[4], british[3].padStart(2,"0"), british[1].padStart(2,"0")].join("-") : /^2\d{3}-\d{2}-\d{2}$/.exec(query)?.[0];
    if (!day) return "";
    const date = new Date(day + "T12:00:00Z");
    return Number.isFinite(+date) && date.toISOString().slice(0,10) === day ? day : "";
  }
  function diaryLink(hash, site) {
    const url = new URL(S.links.diary, location.href);
    if (!["http:","https:"].includes(url.protocol)) return "";
    if (hash) url.hash = hash;
    if (site) url.searchParams.set("site", site);
    return url.href;
  }
  function shopSearchReference(query) {
    const pasted = query.toUpperCase().replace(/^ORDER(?:\s+|(?=[:#]))[:#\s]*/, "")
      .trim().replace(/^[#"'“‘(\[]+|["'”’)\]]+$/g, "").trim();
    const digits = /^SC[\s-]*([A-F0-9]+(?:[\s-]+[A-F0-9]+)*)$/.exec(pasted)?.[1].replace(/[\s-]/g, "");
    return digits?.length === 8 ? "SC-" + digits : "";
  }
  // Keep the Pages filter and the allowlist for returned Diary links in sync.
  const diaryPages = [
    ["day","Kitchen Diary","today daily checks food safety"], ["week","Weekly Diary","this week"],
    ["history","Diary history","last 4 weeks"], ["inspect","EHO inspection mode","inspection pack pdf"],
    ["extras","Extra checks"], ["cleaning","Cleaning checks"], ["prove","Prove it"], ["allergens","Allergens"],
    ["templog","Temperature log"], ["review","4-weekly review"], ["deliveries","Diary deliveries"],
    ["maintenance","Maintenance"], ["fire","Fire safety log"], ["firelog","Fire safety records"],
    ["accidents","Accident book"], ["eho","Last EHO inspection report"], ["plans","HACCP & risk"],
    ["suppliers","Suppliers"], ["contacts","Contacts"], ["staff","Diary staff training"],
    ["onboarding","Onboarding"], ["records","Diary records"], ["setup","Diary setup"],
  ];
  // Forgive a single slip on long page names. Never guess a person, ID or executable action.
  function closePageWord(word, candidate) {
    if (word.length < 5 || Math.abs(word.length - candidate.length) > 1 || !/^[a-z]+$/.test(word)) return false;
    let i = 0;
    while (i < word.length && word[i] === candidate[i]) i++;
    if (word.length > candidate.length) return word.slice(i+1) === candidate.slice(i);
    if (candidate.length > word.length) return word.slice(i) === candidate.slice(i+1);
    return word.slice(i+1) === candidate.slice(i+1) ||
      word[i] === candidate[i+1] && word[i+1] === candidate[i] && word.slice(i+2) === candidate.slice(i+2);
  }
  function pageIndex(site) {
    const destinationsForQuery = [...destinations,
      ...settingsDirectory.flatMap(([, entries]) => entries.map(([id,title,icon,,description,keywords]) => ({id:"settings/" + id,title,icon,group:"Settings",description,keywords}))),
      {id:"consumer/orders",title:"Shop orders",icon:"bag",group:"Consumer (Preview)",description:"Includes older and guest shop orders",keywords:"retail consumer online shop checkout order SC"},
      {id:"rota",alias:"rota",route:"#schedule/week",title:"Rota planner",icon:"clock",group:"People",keywords:"staff rota shifts planning schedule"},
      ...diaryPages.map(([tab,title,keywords]) => ({
        id:tab === "day" ? "diary" : "diary/" + tab, tab, title, keywords, icon:"cal",
        group:tab === "day" ? "Staff" : "Kitchen Diary",
      })),
    ];
    // Only local menus can supply executable actions. Remote hits remain links.
    if (!site) {
      for (const [hub,key,title,icon,route] of newActions()) {
        destinationsForQuery.push({id:"new/"+key, title, icon, route, group:"New", action:title,
          description:"New · " + PAGE_LABELS.get(hub), run:route ? undefined : () => openEditor(key)});
      }
      for (const [key,title,icon,description,keywords] of [
        ["reports","Reports","chart","Sales, accounts, payroll and audit history","reporting exports"],
        ["personalise","Personalise dashboard","tune","Summary cards and priorities","customise customize personalize home"],
        ["shortcuts","My shortcuts","star","Pin pages to Today and Search","favourites favorites pins"],
        ["theme","Theme","moon","Change Admin appearance","dark mode light mode system colours"],
        ["notifications","Notifications","bell","Open work and unread alerts","alerts inbox"]
      ]) {
        destinationsForQuery.push({id:"action/"+key,title,icon,group:"Admin",action:title,description,keywords,
          run:() => dashboardAction("admin-"+key,document.activeElement)});
      }
    }
    return destinationsForQuery.filter(page => !(site === "office" && page.tab)).map(page => {
      const {title, group, id, keywords = "", description = "", tab} = page;
      const text = searchWord(`${title} ${group} ${id} ${keywords} ${description}`);
      let route = page.route || "#" + id;
      if (site && id === "settings/sites" && site !== "office") route += "?site=" + site;
      if (site && id === "schedule/settings") route += "/" + site;
      return {text, tokens:text.split(/[^a-z]+/), item:{...page, key:"page:" + id, subtitle:pageHints[id]?.[0] || description || group,
        route, href:tab ? diaryLink(tab,site) : "", local:true}};
    });
  }
  function searchPages(query, scope, site, cache = new Map()) {
    if (scope !== "all" && scope !== "pages") return [];
    if (!cache.has(site)) cache.set(site,pageIndex(site));
    const index = cache.get(site);
    const day = searchDate(query);
    const rota = "#schedule/week" + (day ? "/" + monday(day) : "");
    const commandsOnly = query.startsWith(">");
    const needle = searchWord(commandsOnly ? query.slice(1).trim() : query);
    const words = needle.split(/\s+/);
    const pages = [];
    const seen = new Set();
    for (const {text,item} of index) {
      if (seen.has(item.id) || (commandsOnly ? !item.action : !needle && item.action) || !words.every(word => text.includes(word))) continue;
      seen.add(item.id);
      pages.push(item);
    }
    if (!commandsOnly && !pages.length && !day && /^[a-z ]{5,}$/i.test(needle)) {
      for (const {text,tokens,item} of index) {
        if (seen.has(item.id) || item.action ||
            !words.every(word => text.includes(word) || tokens.some(token => closePageWord(word,token)))) continue;
        seen.add(item.id);
        pages.push({...item, suggested:true});
        if (pages.length === 5) break;
      }
    }
    const rank = page => searchWord(page.title) === needle || page.alias === needle ? 2 : Number(searchWord(page.title).includes(needle));
    pages.sort((a,b) => rank(b) - rank(a));
    if (day) pages.unshift({key:"page:rota-date",local:true,route:rota,title:"Rota for " + dmyIso(day),subtitle:"People · Weekly rota",icon:"clock",group:"People"});
    return pages;
  }
  function staffSearchRoute(route) {
    const target = URL.canParse(route,location.href) && new URL(route,location.href);
    if (!target || !["http:","https:"].includes(target.protocol) || target.username || target.password) return "";
    const sameWorkspace = link => {
      const app = new URL(link,location.href);
      return app.origin === target.origin && app.pathname === target.pathname;
    };
    // Accept only a dated week from the configured rota. The editor lives in Admin.
    const week = /^#week\/(\d{4}-\d{2}-\d{2})$/.exec(target.hash)?.[1];
    if (week && sameWorkspace(S.links.rota) && !target.search && searchDate(week)) return "#schedule/week/" + week;
    if (sameWorkspace(S.links.diary) &&
      diaryPages.some(([tab]) => target.hash === "#" + tab) &&
      (!target.search || SITES.some(([id]) => target.search === "?site=" + id))) return target.href;
    return "";
  }
  function recordSearchHit(hit) {
    if (!hit || !Object.hasOwn(searchKinds,hit.kind) || typeof hit.route !== "string" || typeof hit.title !== "string") return null;
    const staff = hit.kind === "operation" && !hit.route.startsWith("#") ? staffSearchRoute(hit.route) : "";
    if (!staff && !safeRecordRoutes[hit.kind].test(hit.route)) return null;
    if (hit.kind === "shift") {
      const day = searchDate(hit.route.slice("#schedule/week/".length));
      if (!day || monday(day) !== day) return null;
    }
    const internal = staff.startsWith("#");
    if (searchHidden() && ["business","quickbooks","lot","batch","coffee"].includes(hit.kind)) return null;
    // Imported CRM IDs can contain dots and colons. Keep local directory
    // commands and encoded path separators out of returned customer links.
    if (hit.kind === "business") {
      const {customerId} = crmRoute(parseRoute(hit.route));
      if (!customerId || customerId === "new" || customerId === "tools" ||
          !/^(?:(?:wholesale|consumer):)?[A-Za-z0-9][\w.:-]{0,119}$/.test(customerId)) return null;
    }
    const [group, icon, action] = searchKinds[hit.kind];
    const linked = hit.kind === "quickbooks" && hit.route.includes("tool=account");
    return {...hit, local:false, href:internal ? "" : staff, route:internal ? staff : hit.route,
      group:linked ? "Customers" : group, icon, action:linked ? "Open billing account" : action, key:hit.kind + ":" + hit.id};
  }
  async function openSearchHit(hit, state) {
    if (typeof hit.run === "function") { closeSheet(); return hit.run(); }
    if (hit.href) { location.assign(hit.href); return; }
    const owner = S.me, source = history.state?.adminEntry, hash = location.hash;
    const origin = document.activeElement;
    const route = parseRoute(hit.route);
    saveRoute();
    closeSheet();
    const restored = document.activeElement;
    const shown = await show(route.page, {focusContent:true, settingsSection:route.section, site:route.site,
      peopleRecord:route.peopleRecord, roastRecord:route.roastRecord, scheduleRoute:route.scheduleRoute, paymentHubRoute:route.paymentHubRoute,
      crm:route.page === "crm" ? crmRoute(route) : undefined,
      consumerSection:route.page === "consumer" ? route.section || "overview" : undefined, consumerOrder:route.consumerOrder,
      wholesaleRoute:route.page === "wholesale" && route.section ? {section:route.section,view:route.view,order:route.order} : undefined});
    if (owner !== S.me || shown === undefined) return;
    if (shown && source && !(searchHidden() && searchMoney(state.query)) && history.state?.adminEntry !== source && location.hash !== hash) {
      searchBack.set(source, { ...state, hash });
      if (searchBack.size > 25) searchBack.delete(searchBack.keys().next().value);
    }
    if (shown !== false && document.activeElement === restored) $("#main").focus({preventScroll:true});
    if (shown === false && !origin?.isConnected && scrim.hidden && S.me && location.hash === hash) findPage(restored, state);
  }

  function findPage(opener, saved = {}) {
    if (!S.me || !scrim.hidden) return;
    // Consume the return state once. Closing search and navigating elsewhere
    // must not resurrect the old query on a later Back.
    searchBack.delete(history.state?.adminEntry);
    const owner = S.me;
    let scope = saved.scope || "all", site = saved.site || "", active = saved.active || "", detailOpen = !!saved.detailOpen;
    let pageRows = [], pins = [], records = [], rows = [], unavailable = [], denied = false, pending = false, waitingForSelection = !!saved.active;
    let timer, request, hoverTimer, hovered, revision = 0, selectedManually = !!saved.active;
    const hidden = () => searchHidden();
    openSheet(html`<form class="sheetform admin-page-finder admin-search" role="search">
      <header class="admin-search-head">
        <h2 id="sheetTitle">Search Admin</h2>
        <div class="admin-finder-query"><label class="search">${svg("search")}<input id="adminPageQuery" type="search" autocomplete="off" maxlength="80" spellcheck="false" enterkeyhint="search" placeholder="Search Admin" aria-label="Search Admin" value="${hidden() && searchMoney(saved.query || "") ? "" : saved.query || ""}"></label><button type="button" data-search="clear" aria-label="Clear search">${svg("x")}</button></div>
        <button type="button" class="btn soft" data-search="filters" aria-label="Search filters" aria-expanded="false" aria-controls="adminSearchFilters" title="Filters">${svg("tune")}<span>Filters</span></button>
        <button type="button" class="btn soft" data-sheet="close" aria-label="Close search">${svg("x")}<span>Close</span></button>
      </header>
      <section id="adminSearchFilters" class="admin-search-advanced" aria-label="Filter records" hidden>
        <h3>Filters</h3>
        <div class="admin-filter-fields">
          <label class="field"><span class="fl">Search in</span><select name="scope" aria-label="Search in">${searchScopes.map(([id,label]) => html`<option value="${id}">${id === "all" ? "Everything" : label}</option>`)}</select></label>
          <label class="field"><span class="fl">Site</span><select name="site" aria-label="Site"><option value="">All sites</option>${ROTA_SITES.map(([id,name]) => html`<option value="${id}">${name}</option>`)}</select></label>
        </div>
        <div class="admin-filter-fields admin-filter-period">
          <label class="field"><span class="fl">Status</span><select name="status"><option value="">Any status</option>
            ${searchStatuses.map(([name,type,list]) => html`<optgroup label="${name}" data-scope="${type}">${list.map(([id,label]) => html`<option value="${id}">${label}</option>`)}</optgroup>`)}
          </select></label>
          <label class="field"><span class="fl">Date range</span><select name="range"><option value="">All dates</option>
            ${searchRanges.map(range => html`<option value="${range.toLowerCase()}">${range}</option>`)}<option value="custom">Custom dates</option>
          </select></label>
          <label class="field" hidden><span class="fl">From</span><input type="date" name="from" min="2000-01-01" max="2999-12-31"></label>
          <label class="field" hidden><span class="fl">To</span><input type="date" name="to" min="2000-01-01" max="2999-12-31"></label>
        </div>
        <div class="admin-filter-fields admin-filter-money">
          <label class="field"><span class="fl">Minimum total</span><span class="admin-search-sterling"><span aria-hidden="true">£</span><input type="text" name="min" inputmode="decimal" placeholder="No minimum" maxlength="22" autocomplete="off" aria-label="Minimum total"></span></label>
          <label class="field"><span class="fl">Maximum total</span><span class="admin-search-sterling"><span aria-hidden="true">£</span><input type="text" name="max" inputmode="decimal" placeholder="No maximum" maxlength="22" autocomplete="off" aria-label="Maximum total"></span></label>
        </div>
        <p class="admin-filter-hint"></p>
        <p role="alert" hidden></p>
        <div class="admin-search-actions"><button type="button" class="btn soft" data-search="cancel">Cancel</button>
          <button type="button" class="btn" data-search="apply">Apply filters</button></div>
        <div class="admin-search-lookup"><h4 class="admin-search-kicker">Quick lookup</h4>
          <div class="admin-search-shortcuts" role="group" aria-label="Search shortcuts">
            ${searchShortcuts.map(([prefix,label,name]) => html`<button type="button" data-search-prefix="${prefix}" aria-label="${name}" ${prefix === "£" && hidden() ? "hidden" : ""}>${label}</button>`)}
          </div>
        </div>
      </section>
      <div class="admin-search-body">
        <div class="admin-search-results" id="adminPageResults" role="group" aria-label="Search results"></div>
        <aside class="admin-search-preview" aria-label="Result preview">
          <button type="button" class="admin-search-back" data-search="back">‹ Back to results</button>
          <div class="admin-search-detail"></div>
        </aside>
      </div>
      <footer class="admin-search-footer"><span role="status"></span><span class="admin-search-unavailable"></span>
        <span class="admin-search-keys" aria-hidden="true"><kbd>↑ ↓</kbd> Navigate <kbd>Enter</kbd> Select <kbd>Esc</kbd> Close</span></footer>
    </form>`, (action) => {
      if (action !== "submit") return;
      if (!panel.hidden) applyFilters();
      else if (!pending && fullQuery()) activate(rows.find(row => row.key === active));
    }, opener);
    const form = sheet.querySelector(".admin-search"), input = $("#adminPageQuery"), results = $("#adminPageResults");
    const body = form.querySelector(".admin-search-body"), detail = form.querySelector(".admin-search-detail");
    const footer = form.querySelector(".admin-search-footer [role=status]");
    const warning = form.querySelector(".admin-search-unavailable");
    const clear = form.querySelector('[data-search="clear"]');
    const filterButton = form.querySelector('[data-search="filters"]'), panel = $("#adminSearchFilters");
    const [scopeField,siteControl,statusField,rangeField,fromField,toField,minField,maxField] =
      ["scope","site","status","range","from","to","min","max"].map(name => form.elements.namedItem(name));
    const filterError = panel.querySelector("[role=alert]");
    let dateSummary = "", blockedAmount = false, criteria, filterIssue = "";
    let more = [], capped = [], expanded = new Set(), expanding = "";
    const amountQuery = searchMoney;
    // Keep the name editable independently of controls the user has applied.
    // The API and return navigation still use the same canonical search string.
    let applied = hidden() && amountQuery(saved.query || "") ? [] : saved.applied || [];
    if (applied.length) input.value = saved.text;
    const fullQuery = () => [input.value.trim(), ...applied.map(item => item.term)].filter(Boolean).join(" ");
    function filterTerms({status,range,from,to,min,max}) {
      const terms = [];
      if (status) {
        const label = [...statusField.options].find(option => option.value === status)?.textContent;
        if (label) terms.push({key:"status",label,term:"status:" + status});
      }
      if (min || max) {
        const amount = value => searchPrice.format(moneyInput(value) / 100);
        const label = min && max ? amount(min) + " – " + amount(max) : min ? "From " + amount(min) : "Up to " + amount(max);
        const term = [min && "min:£" + min,max && "max:£" + max].filter(Boolean).join(" ");
        terms.push({key:"total",label,term});
      }
      if (range === "custom") {
        const label = from && to ? from === to ? dmyIso(from) : dmyIso(from) + " – " + dmyIso(to)
          : from ? "From " + dmyIso(from) : "To " + dmyIso(to);
        const term = [from && "from:" + from,to && "to:" + to].filter(Boolean).join(" ");
        terms.push({key:"date",label,term});
      } else if (range) terms.push({key:"date",label:range[0].toUpperCase() + range.slice(1),term:range});
      return terms;
    }
    const currentFilters = () => {
      const raw = readSearchFilters(fullQuery());
      // Use the server's interpretation when someone types a phrase, UK date or range.
      // Preserve relative periods on editing so "last week" remains relative.
      if (!criteria || criteria.intent === "rota") return raw;
      const {text,status,intent,amountPence,minPence,maxPence,dates} = criteria;
      if (typeof text !== "string") return raw;
      if (!status && !dates && minPence == null && maxPence == null && amountPence == null) return raw;
      const withLabel = intent !== "shift" && intentPrefix[intent] ? intentPrefix[intent] + (criteria.named ? "for " : "") : "";
      const exact = amountPence == null ? "" : "£" + amountText(amountPence);
      const relative = raw.range && raw.range !== "custom";
      return {base:[text,exact].filter(Boolean).join(" "), prefix:withLabel, status:status || "",
        shift:intent === "shift", range:relative ? raw.range : dates ? "custom" : "", from:dates?.from || "", to:dates?.to || "",
        min:amountText(minPence), max:amountText(maxPence)};
    };
    let editingFilters;
    const changedFields = new Set();
    const applyButton = panel.querySelector('[data-search="apply"]');
    function filterContext() {
      const type = scopeField.value;
      const shift = type === "people", roast = type === "roastery";
      const period = type !== "customers" && type !== "pages";
      const money = !hidden() && period && !shift && !roast;
      panel.querySelector(".admin-filter-period").hidden = !period;
      panel.querySelector(".admin-filter-money").hidden = !money;
      for (const group of statusField.querySelectorAll("optgroup")) {
        group.hidden = group.disabled = type !== "all" && type !== group.dataset.scope || hidden() && group.dataset.scope === "roastery";
      }
      minField.disabled = maxField.disabled = !money;
      const hint = panel.querySelector(".admin-filter-hint");
      hint.hidden = !period;
      hint.textContent = shift ? "Shift dates default to this week."
        : roast ? "Dates apply to roast batches. Stock levels are current."
        : (money ? "Totals apply to orders, invoices and receipts. " : "") + "Dates use UK time.";
    }
    scopeField.addEventListener("change", () => {
      if (statusField.value && scopeField.value !== "all" && statusField.selectedOptions[0].parentElement.dataset.scope !== scopeField.value) {
        statusField.value = "";
        changedFields.add("status");
      }
      filterContext();
    });
    statusField.addEventListener("change", () => {
      if (statusField.value && scopeField.value === "all") {
        scopeField.value = statusField.selectedOptions[0].parentElement.dataset.scope;
        changedFields.add("scope");
      }
      filterContext();
    });
    function showCustomDates() {
      for (const field of [fromField,toField]) {
        field.closest("label").hidden = field.disabled = rangeField.value !== "custom" || panel.hidden;
      }
    }
    rangeField.addEventListener("change", showCustomDates);
    panel.addEventListener("input", event => { changedFields.add(event.target.name); filterError.hidden = true; });
    function fillFilters() {
      // A delayed interpretation can fill untouched controls, never overwrite an edit.
      editingFilters = currentFilters();
      if (!changedFields.has("scope")) scopeField.value = editingFilters.shift ? "people" : scope;
      if (!changedFields.has("site")) siteControl.value = site;
      for (const field of [statusField,rangeField,fromField,toField,minField,maxField]) {
        if (!changedFields.has(field.name)) field.value = editingFilters[field.name];
      }
      filterContext();
      showCustomDates();
    }
    function toggleFilters(open) {
      panel.hidden = !open;
      filterButton.setAttribute("aria-expanded",String(open));
      filterError.hidden = true;
      if (open) {
        changedFields.clear();
        applyButton.disabled = pending && !criteria;
        fillFilters();
        panel.scrollTop = 0;
        scopeField.focus({preventScroll:true});
      } else {
        editingFilters = null;
        scopeField.value = scope;
        siteControl.value = site;
        minField.value = maxField.value = "";
      }
      showCustomDates();
    }
    function applyFilters() {
      if (applyButton.disabled) return;
      const {base, prefix, shift} = editingFilters;
      const invalid = text => {
        filterError.hidden = false;
        filterError.textContent = text;
        filterError.scrollIntoView({block:"nearest"});
      };
      const type = scopeField.value;
      const navigationOnly = [...changedFields].every(name => name === "site" || name === "scope");
      const submit = () => {
        site = siteControl.value;
        localPages = undefined;
        toggleFilters(false);
        resetSelection();
        update(undefined,true);
        filterButton.focus({preventScroll:true});
      };
      if (navigationOnly) {
        scope = type;
        submit();
        return;
      }
      const period = type !== "pages" && type !== "customers";
      const status = period ? statusField.value : "", range = period ? rangeField.value : "";
      const min = minField.disabled ? "" : moneyInput(minField.value), max = maxField.disabled ? "" : moneyInput(maxField.value);
      if (min === null || max === null) return invalid("Enter pounds with up to two decimal places.");
      if (min !== "" && max !== "" && min > max) return invalid("The maximum must be at least the minimum.");
      const amount = min !== "" || max !== "";
      if ((amount || amountQuery(base)) && ["people","roastery"].includes(type)) return invalid("Clear the total before filtering shifts or roastery records.");
      if (siteControl.value && (amount || ["orders","money"].includes(type))) return invalid("Select All sites above to search orders, invoices and receipts.");
      if (amount && amountQuery(base)) return invalid("Clear the exact amount in the search box before adding a range.");
      const rota = type === "people" && (status || range || shift);
      const keepLabel = prefix && (!status || status === editingFilters.status) && (status || range || amount || amountQuery(base));
      const text = ((rota && !status && !/^shifts?\b/i.test(base) ? "shifts " : keepLabel ? prefix : "") + base).trim();
      if (range === "custom") {
        const from = fromField.value, to = toField.value;
        if (!from && !to || !fromField.validity.valid || !toField.validity.valid) return invalid("Enter a valid start or end date.");
        if (from && to && from > to) return invalid("The end date must be on or after the start date.");
      }
      if (range && ["available","empty"].includes(status)) return invalid("Choose All dates to search current lot stock.");
      const terms = filterTerms({status,range,from:fromField.value,to:toField.value,min:amountText(min),max:amountText(max)});
      if ([text,...terms.map(item => item.term)].filter(Boolean).join(" ").length > input.maxLength) return invalid("Shorten the search to fit these filters within 80 characters.");
      scope = type === "all" && amount ? "money" : type;
      input.value = text;
      applied = terms;
      submit();
    }
    const shortcuts = [...form.querySelectorAll("[data-search-prefix]")];
    const pageCache = new Map();
    let localPages;
    const localPage = id => {
      localPages ??= new Map(searchPages("", "pages", site, pageCache).map(page => [page.id, page]));
      return localPages.get(id);
    };
    siteControl.value = site;
    const getShortcut = query => searchShortcuts.find(([prefix]) => query.toLowerCase().startsWith(prefix));
    const shortcutPrompt = () => {
      const query = input.value.trimStart();
      const shortcut = getShortcut(query);
      return !applied.length && shortcut && query.trim().toLowerCase() === shortcut[0].trim() ? shortcut[4] : "";
    };
    function syncControls() {
      const shortcut = getShortcut(input.value.trimStart());
      form.classList.toggle("has-query", !!fullQuery());
      clear.hidden = !input.value && !blockedAmount;
      if (panel.hidden) {
        siteControl.value = site;
        scopeField.value = scope;
      }
      scopeField.querySelector('[value="roastery"]').disabled = hidden();
      for (const button of shortcuts) {
        button.hidden = button.dataset.searchPrefix === "£" && hidden();
        button.setAttribute("aria-pressed", String(!button.hidden && button.dataset.searchPrefix === shortcut?.[0]));
      }
    }
    const state = () => ({query:fullQuery(),text:input.value,applied,scope,site,active,detailOpen,expanded:[...expanded]});
    const current = (version) => revision === version && form.isConnected && S.me === owner;
    const safeText = value => hidden() ? String(value || "").replace(/(?:£|€|\$)\s*\d[\d,.]*/g, "Figures hidden") : value;
    const statusBadge = status => status ? html`<span class="admin-search-status ${/^(paid|applied|settled|complete|delivered)$/i.test(status) ? "ok" : /overdue|needs refresh|review|on hold/i.test(status) ? "warn" : ""}">${status}</span>` : "";
    const highlight = value => {
      const text = String(safeText(value) || "");
      const query = (criteria?.text ?? input.value).trim();
      const index = query.length >= 2 ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
      if (index < 0) return text;
      return html`${text.slice(0,index)}<mark>${text.slice(index,index + query.length)}</mark>${text.slice(index + query.length)}`;
    };
    const rowsUnder = (label, list, browse = false) => list.length || browse ? html`${browse
      ? html`<div class="admin-start-heading admin-browse"><h3 class="admin-search-group">${label}</h3>
        <button type="button" data-search="browse">All pages${svg("chev")}</button></div>`
      : html`<h3 class="admin-search-group">${label} ${list.length > 1 && fullQuery() ? html`<span>${list.length}</span>` : ""}</h3>`}${list.map(row => html`
      <button class="admin-search-option item" data-kind="${row.kind || "page"}" type="button" data-search-result="${row.key}" aria-current="${row.key === active}"
        aria-label="${[safeText(row.title),safeText(row.subtitle),!hidden() && Number.isSafeInteger(row.amountPence) && searchPrice.format(row.amountPence / 100),safeText(row.status)].filter(Boolean).join(" ")}">
        <span class="ic acc" aria-hidden="true">${svg(row.icon)}</span><span class="tx"><b>${highlight(row.title)}</b><span>${highlight(row.subtitle)}</span>
          ${!hidden() && Number.isSafeInteger(row.amountPence) && Math.abs(row.amountPence) >= 10000000 ? html`<b>${searchPrice.format(row.amountPence / 100)}</b>` : ""}
        </span>
        ${!hidden() && Number.isSafeInteger(row.amountPence) && Math.abs(row.amountPence) < 10000000 ? html`<span class="admin-search-value">
          <b>${searchPrice.format(row.amountPence / 100)}</b>${statusBadge(row.status)}</span>`
          : statusBadge(safeText(row.status)) || html`<span class="chev" aria-hidden="true">${svg("chev")}</span>`}
      </button>`)}` : "";
    let previewKey;
    function renderDetail() {
      if (previewKey !== active) {
        detail.closest(".admin-search-preview").scrollTop = 0;
        previewKey = active;
      }
      const selected = rows.find(row => row.key === active);
      body.classList.toggle("is-detail", detailOpen && !!selected);
      for (const button of results.querySelectorAll("[data-search-result]")) button.setAttribute("aria-current", String(button.dataset.searchResult === active));
      if (!selected) { put(detail, html`<p class="admin-search-empty">Select a result to preview it.</p>`); return; }
      const {title,subtitle,status,details,matchReason,amountPence,refreshedAt} = selected;
      const facts = Array.isArray(details) ? details.filter(item => item && typeof item.label === "string" && typeof item.value === "string" &&
        !(hidden() && /amount|balance|total|unapplied|money|price|value|paid/i.test(item.label))) : [];
      if (!hidden() && Number.isFinite(amountPence) && !facts.some(item => /amount|total/i.test(item.label))) facts.push({label:"Amount",value:searchPrice.format(amountPence / 100)});
      if (matchReason && !facts.some(item => item.label === "Matched by")) facts.push({label:"Matched by",value:matchReason});
      if (Number.isFinite(refreshedAt)) facts.push({label:"QuickBooks refreshed",value:dmy(refreshedAt) + " " + hm(refreshedAt)});
      const related = selected.local ? (pageHints[selected.id] || []).slice(1).map(localPage).filter(Boolean) : [];
      put(detail, html`<div class="admin-preview-title" data-kind="${selected.kind || "page"}"><span class="ic acc">${svg(selected.icon)}</span><p class="admin-search-kicker">${selected.group}</p></div><h3>${safeText(title)}</h3>
        <div class="admin-search-meta"><span>${safeText(subtitle)}</span>${statusBadge(safeText(status))}</div>
        ${facts.length ? html`<dl class="admin-search-facts">${facts.map(({label,value}) => html`<div><dt>${safeText(label)}</dt><dd>${safeText(value)}</dd></div>`)}</dl>` : ""}
        <div class="admin-search-actions">${typeof selected.run === "function"
          ? html`<button type="button" class="btn" data-search="open">${selected.action}</button>`
          : html`<a class="btn" href="${selected.href || selected.route}" data-search="open">${selected.action || "Open page"}</a>`}</div>
        ${selected.kind === "person" && title.length <= 56 ? html`<div class="admin-search-actions"><button type="button" class="btn soft" data-find-shifts="this week">Shifts this week</button>
          <button type="button" class="btn soft" data-find-shifts="next week">Next week</button></div>` : ""}
        ${selected.kind === "business" && title.length <= input.maxLength && !hidden() ? html`<div class="admin-search-related">
          <h4 class="admin-search-kicker">Search this name</h4>
          <div class="admin-search-actions"><button type="button" class="btn soft" data-find-name="orders">Find orders</button>
            <button type="button" class="btn soft" data-find-name="money">Find payments & invoices</button></div></div>` : ""}
        ${related.length ? html`<nav class="admin-search-related" aria-label="Related pages"><h4 class="admin-search-kicker">Related pages</h4>
          ${related.map(page => html`<a href="${page.route}" data-search-page="${page.id}">${svg(page.icon)}<span>${page.title}</span>${svg("chev")}</a>`)}</nav>` : ""}`);
    }
    function render() {
      cancelHover();
      const focused = document.activeElement;
      const focusKey = results.contains(focused) ? focused.dataset.searchResult : "";
      const focusChip = results.contains(focused) ? focused.dataset.removeFilter : "";
      const focusReset = results.contains(focused) && focused.dataset.search === "reset";
      const retryFocused = warning.contains(focused);
      const openFocused = detail.contains(focused);
      const focusAction = openFocused && ["data-search","data-search-page","data-find-name","data-find-shifts"].find(key => focused.hasAttribute(key));
      const best = records[0];
      const other = best ? records.slice(1) : [];
      const groups = [...new Set(other.map(row => row.group))];
      const needle = searchWord(fullQuery());
      const exactPage = pageRows.find(page => searchWord(page.title) === needle || page.alias === needle);
      const filtered = /(?:^| )(?:status|min|max):/i.test(needle) || !!dateSummary ||
        !!criteria?.status || criteria?.minPence != null || criteria?.maxPence != null;
      const match = best && !filtered && best.score >= 85 && (best.score >= 100 || !exactPage) &&
        best.score > (records[1]?.score || 0);
      const leading = match ? [best] : [];
      const grouped = match ? other : records;
      const groupsToShow = match ? groups : [...new Set(records.map(row => row.group))];
      const pagesFirst = !!exactPage && !match;
      const recordRows = [...leading, ...groupsToShow.flatMap(group => grouped.filter(row => row.group === group))];
      rows = pagesFirst ? [...pageRows,...recordRows] : [...recordRows,...pageRows];
      if ((!waitingForSelection || !pending) && !rows.some(row => row.key === active)) {
        // A refreshed search may no longer contain the record the user opened.
        // Do not leave another record open in its place on phones.
        detailOpen = selectedManually = false;
        active = rows[0]?.key || "";
      }
      const query = fullQuery();
      const phoneScope = ["all","orders","customers"].includes(scope);
      const searchHint = scope === "roastery" && !hidden() ? "Search by batch, supplier, coffee or tasting note." :
        phoneScope ? "Try a name, reference or wholesale phone number." : "Search by reference, name or page.";
      const empty = denied ? "You no longer have permission to search Admin."
        : hidden() && ["customers","roastery"].includes(scope) ? "No matching results while figures are hidden. Show figures to search these records."
        : site && (["orders","customers","money"].includes(scope) || scope === "roastery" && site !== "roastery") ? "Choose All sites to search these records."
        : filterIssue ? filterIssue
        : query.startsWith(">") ? "No matching actions. Type > to see all actions."
        : query.length < 2 && scope !== "pages" ? "Enter at least 2 characters to search records." : "No matching Admin pages or records.";
      const prompt = !query || hidden() && amountQuery(query) ? searchHint : shortcutPrompt() || empty;
      const pages = html`${rowsUnder("My shortcuts", pins)}${rowsUnder(query.startsWith(">") ? "Actions" : pageRows[0]?.suggested ? "Suggested pages" : query ? "Pages" : "Go to",pageRows.filter(page => !pins.includes(page)),!query && !site && scope === "all" && !denied)}`;
      const examples = !query && !site && !denied ? searchExamples.flatMap(([title,,type,icon],i) => {
        if (type === "roastery" && hidden() || (scope === "all" ? i >= 4 : scope !== type)) return [];
        return [html`<button type="button" data-example="${i}">${svg(icon)}${title}</button>`];
      }) : [];
      const starters = examples.length ? html`<div class="admin-start-heading"><h3 class="admin-search-group">Quick searches</h3>
        ${scope === "all" ? html`<button type="button" data-search="commands">${svg("plus")}Actions</button>` : ""}</div>
        <div class="admin-search-examples">${examples}</div>` : "";
      const section = group => {
        const hits = grouped.filter(row => row.group === group);
        const sources = new Set(hits.map(hit => recordSources[hit.kind]));
        return html`${rowsUnder(group,hits)}
          ${more.filter(source => sources.has(source)).map(source => html`<button type="button" class="admin-search-more" data-more="${source}"
            ${pending ? "disabled" : ""}>${expanding === source ? "Loading…" : "Show more " + source}${svg("chev")}</button>`)}
          ${capped.filter(source => sources.has(source)).map(source => html`<p class="admin-search-limit">Showing 30 matches in ${source}. Add a filter to narrow the list.</p>`)}`;
      };
      const tags = [...applied];
      if (site) tags.unshift({key:"site",label:ROTA_SITES.find(([id]) => id === site)?.[1] || site});
      if (scope !== "all" && !applied.some(item => item.key === "status")) {
        tags.unshift({key:"scope",label:searchScopes.find(([id]) => id === scope)[1]});
      }
      const {status,range,min,max} = currentFilters();
      const hasFilters = tags.length || status || range || min || max;
      const chips = hasFilters ? html`<div class="admin-search-chips" role="group" aria-label="Applied filters">
        ${tags.map(({key,label}) => html`<button type="button" data-remove-filter="${key}" aria-label="Remove ${label}">${label}${svg("x")}</button>`)}
        <button type="button" data-search="reset" aria-label="Reset filters">Reset</button>
      </div>` : "";
      put(results, html`${chips}${starters}${pagesFirst ? pages : ""}${rowsUnder("Best match",leading)}${groupsToShow.map(section)}${pagesFirst ? "" : pages}
        ${!rows.length && !examples.length ? html`<div class="admin-search-empty">${pending ? "Searching records…" : prompt}
          ${query && !pending && !denied && !shortcutPrompt() && hasFilters ? html`<button type="button" class="btn soft" data-search="broaden">Clear filters and search again</button>` : ""}</div>` : ""}`);
      footer.textContent = (pending ? "Searching records…" : blockedAmount ? searchHint : !query && phoneScope && rows.length ? searchHint :
        rows.length ? "Showing " + plural(rows.length,"result") + (more.length || capped.length ? " · Top matches" : "") : query ? prompt : "") +
        (dateSummary ? " · " + dateSummary : "") +
        (site && rows.length ? " · Matching site only" : "");
      put(warning, html`${unavailable.length ? html`<span role="status">Some results are unavailable.</span>${unavailable.map(source => html`<button type="button" data-retry="${source}">Retry ${source}</button>`)}` : ""}`);
      renderDetail();
      if (focusKey) (findButton(focusKey) || input).focus({preventScroll:true});
      if (focusReset) (results.querySelector('[data-search="reset"]') || input).focus({preventScroll:true});
      if (focusChip) (results.querySelector(`[data-remove-filter="${CSS.escape(focusChip)}"]`) || input).focus({preventScroll:true});
      if (active && (focusKey || selectedManually)) revealResult(active);
      if (retryFocused) (warning.querySelector("button") || input).focus({preventScroll:true});
      if (openFocused) (focusAction && detail.querySelector(`[${focusAction}="${CSS.escape(focused.getAttribute(focusAction))}"]`) || input).focus({preventScroll:true});
    }
    function findButton(key) {
      return results.querySelector(`[data-search-result="${CSS.escape(key)}"]`);
    }
    function revealResult(key) {
      const button = findButton(key);
      if (!button || !results.clientHeight) return;
      const area = results.getBoundingClientRect(), row = button.getBoundingClientRect();
      if (row.top < area.top) results.scrollTop -= area.top - row.top + 8;
      else if (row.bottom > area.bottom) results.scrollTop += row.bottom - area.bottom + 8;
    }
    // A brief pause previews the row without opening a page as the pointer
    // travels across the list. Ignore touch scrolling and keyboard navigation.
    function cancelHover() {
      clearTimeout(hoverTimer);
      hovered = null;
    }
    results.addEventListener("pointermove", event => {
      if (event.pointerType !== "mouse" || searchMobile.matches || event.buttons) return;
      const button = event.target.closest("[data-search-result]");
      if (button === hovered) return;
      cancelHover();
      if (!button || button.dataset.searchResult === active) return;
      hovered = button;
      hoverTimer = setTimeout(() => {
        if (button.isConnected && button.matches(":hover") && !searchMobile.matches) {
          select(rows.find(row => row.key === button.dataset.searchResult));
        }
      }, 160);
    });
    results.addEventListener("pointerleave", cancelHover);
    results.addEventListener("focusin", event => {
      const key = event.target.dataset.searchResult;
      if (key && key !== active && !searchMobile.matches) select(rows.find(row => row.key === key));
    });
    function select(row, open = false) {
      if (!row) return;
      selectedManually = true;
      active = row.key;
      detailOpen = open;
      renderDetail();
      if (open && searchMobile.matches) form.querySelector(".admin-search-back").focus();
    }
    function activate(row) {
      if (!row) return;
      if (row.local && !row.suggested || detailOpen && row.key === active) { void openSearchHit(row,state()); return; }
      select(row,true);
    }
    function back() {
      detailOpen = false;
      renderDetail();
      (findButton(active) || input).focus({preventScroll:true});
      revealResult(active);
    }
    function update(source, immediate = false, expand = false, restoreSource = "") {
      clearTimeout(timer);
      request?.abort();
      const version = ++revision;
      const query = fullQuery();
      const tooLong = query.length > input.maxLength;
      const suppress = tooLong || hidden() && amountQuery(query) || Boolean(shortcutPrompt());
      if (!source) {
        denied = false;
        more = [];
        capped = [];
        expanded.clear();
        criteria = null;
        filterIssue = tooLong ? "Shorten the search or remove a filter to fit 80 characters." : "";
        dateSummary = "";
        records = [];
        unavailable = [];
        pageRows = suppress ? [] : searchPages(query,scope,site,pageCache);
        pins = !query && !site && scope === "all" ? pinnedIds().map(id => pageRows.find(row => row.id === id)).filter(Boolean) : [];
        if (!query && !site && scope === "all") {
          pageRows = [...pins, ...pageRows.filter(row => !pins.includes(row) && searchHomePages.has(row.id))];
        }
        const shopReference = shopSearchReference(query);
        if (!site && shopReference && ["all","orders","pages"].includes(scope)) {
          pageRows.unshift({local:true,key:"page:shop-lookup",title:"Look up in Shop orders",subtitle:"Includes older and guest shop orders",icon:"bag",group:"Consumer (Preview)",route:"#consumer/orders?order=" + shopReference});
        }
      }
      syncControls();
      const knownKeys = expand ? new Set(records.map(hit => hit.key)) : null;
      expanding = expand ? source : "";
      pending = !suppress && !query.startsWith(">") && query.length >= 2 && scope !== "pages";
      if (!panel.hidden) applyButton.disabled = pending && !criteria;
      render();
      if (!pending) return;
      const run = async () => {
        const controller = request = new AbortController();
        try {
          const reply = await api("POST","/api/admin/search",{q:query,scope,site:site || undefined,source,
            expand:expand || undefined,explain:true,hidden:hidden()},controller.signal);
          if (!current(version)) return;
          if (!Array.isArray(reply.results) || !Array.isArray(reply.unavailable)) throw new Error("Invalid search response.");
          const hits = reply.results.map(recordSearchHit).filter(hit => hit && (!source || recordSources[hit.kind] === source));
          const subset = values => Array.isArray(values) ? values.filter(name => sourceNames.has(name) && (!source || name === source)) : [];
          const updateSources = (names,values) => [...new Set([...names.filter(name => name !== source), ...subset(values)])];
          if (!source) {
            criteria = reply.criteria ? {...reply.criteria,dates:reply.dates} : null;
            filterIssue = reply.invalidFilters ? "Check the dates, amounts and status, then search again."
              : reply.incompatible ? "These filters don’t match this category. Try All or clear the filters." : "";
            const {from,to} = reply.dates || {};
            if (from || to) dateSummary = from && to ? from === to ? dmyIso(from) : dmyIso(from) + " – " + dmyIso(to)
              : from ? "From " + dmyIso(from) : "To " + dmyIso(to);
            syncControls();
            if (!panel.hidden && criteria) fillFilters();
          }
          if (!source || !reply.unavailable.includes(source)) {
            // Refresh just this group, including removing any row that no longer matches.
            const others = source ? records.filter(hit => recordSources[hit.kind] !== source) : [];
            records = [...new Map([...others,...hits].map(hit => [hit.key,hit])).values()].sort((a,b) => (b.score || 0) - (a.score || 0));
            more = updateSources(more,reply.more);
            capped = updateSources(capped,reply.capped);
            if (expand) expanded.add(source);
          }
          unavailable = source ? [...new Set([...unavailable.filter(item => item !== source),...reply.unavailable])] : reply.unavailable;
        } catch (error) {
          if (!current(version)) return;
          if (error?.status === 403) {
            // A retry may follow a change in the signed-in admin's access.
            denied = true;
            criteria = null;
            more = capped = [];
            expanded.clear();
            pins = [];
            dateSummary = "";
            records = [];
            pageRows = [];
            unavailable = [];
          } else unavailable = [...new Set([...unavailable,source || "records"])];
        } finally {
          if (current(version)) {
            const duplicateLinks = new Set(records.map(row => row.href || row.route));
            pageRows = pageRows.filter(row => !duplicateLinks.has(row.href || row.route));
            if (!selectedManually) active = "";
            if (restoreSource && more.includes(restoreSource) && !records.some(hit => hit.key === active)) {
              update(restoreSource,true,true);
              return;
            }
            const firstNew = knownKeys && !waitingForSelection && records.find(hit => !knownKeys.has(hit.key));
            pending = waitingForSelection = false;
            applyButton.disabled = false;
            expanding = "";
            if (firstNew && !detailOpen && !input.matches(":focus")) {
              active = firstNew.key;
              selectedManually = true;
            }
            render();
            if (firstNew && firstNew.key === active) findButton(active)?.focus({preventScroll:true});
          }
        }
      };
      if (immediate) void run(); else timer = setTimeout(run,115);
    }
    const resetSelection = () => { results.scrollTop = 0; active = ""; detailOpen = waitingForSelection = selectedManually = false; };
    input.addEventListener("compositionstart", () => { clearTimeout(timer); request?.abort(); revision++; });
    function edited(event) {
      if (event.isComposing) return;
      blockedAmount = hidden() && (amountQuery(input.value) || blockedAmount && /^[\d ,.]+$/.test(input.value));
      if (blockedAmount) input.value = "";
      if (input.value.trimStart().startsWith(">")) {
        scope = "all";
        site = siteControl.value = "";
        applied = [];
        localPages = undefined;
      }
      if (!panel.hidden) toggleFilters(false);
      resetSelection();
      update();
    }
    input.addEventListener("compositionend", edited);
    input.addEventListener("input", edited);
    form.addEventListener("click", (event) => {
      const button = event.target.closest("button,a");
      if (!button) return;
      if (button.dataset.search === "filters") {
        toggleFilters(panel.hidden);
        if (panel.hidden) input.focus();
        return;
      }
      if (button.dataset.search === "cancel") { toggleFilters(false); filterButton.focus(); return; }
      if (button.dataset.search === "apply") { applyFilters(); return; }
      if (button.dataset.searchPrefix) {
        site = siteControl.value;
        localPages = undefined;
      }
      if (!panel.hidden) toggleFilters(false);
      blockedAmount = false;
      if (button.dataset.removeFilter) {
        if (button.dataset.removeFilter === "scope") scope = "all";
        if (button.dataset.removeFilter === "site") { site = ""; localPages = undefined; }
        applied = applied.filter(item => item.key !== button.dataset.removeFilter);
        if (scope === "people" && button.dataset.removeFilter === "status" && applied.some(item => item.key === "date")
            && !/^shifts?\b/i.test(input.value)) input.value = ("shifts " + input.value).trim();
        resetSelection();
        update(undefined,true);
        input.focus();
      } else if (button.dataset.more && sourceNames.has(button.dataset.more)) {
        update(button.dataset.more,true,true);
      } else if (button.dataset.search === "browse") {
        scope = "pages";
        resetSelection();
        update();
        input.focus();
      } else if (button.dataset.search === "commands") {
        applied = [];
        input.value = ">";
        resetSelection();
        update();
        input.focus();
      } else if (button.dataset.findShifts) {
        const person = rows.find(row => row.key === active && row.kind === "person");
        if (!person) return;
        scope = "people";
        applied = [];
        input.value = "shifts " + person.title + " " + button.dataset.findShifts;
        resetSelection();
        update(undefined,true);
        input.focus();
      } else if (button.dataset.example !== undefined) {
        const [,query,type] = searchExamples[Number(button.dataset.example)];
        const filters = readSearchFilters(query);
        applied = filterTerms(filters);
        input.value = filters.base;
        scope = type;
        resetSelection();
        update(undefined,true);
        input.focus();
      } else if (button.dataset.findName) {
        const selected = rows.find(row => row.key === active);
        if (selected?.kind !== "business" || hidden()) return;
        applied = [];
        input.value = selected.title;
        scope = button.dataset.findName;
        resetSelection();
        update(undefined,true);
        input.focus();
      } else if (button.dataset.searchPrefix) {
        const [prefix,,,nextScope] = searchShortcuts.find(([prefix]) => prefix === button.dataset.searchPrefix);
        const query = input.value.trimStart();
        applied = [];
        const previous = getShortcut(query + " ");
        const value = previous ? query.slice(previous[0].length).trim() : query.trim();
        input.value = (prefix + (prefix === "£" && !/^[\d,.]+$/.test(value) ? "" : value)).slice(0,input.maxLength);
        scope = nextScope;
        resetSelection();
        update();
        input.focus();
        input.setSelectionRange(prefix.length,input.value.length);
      } else if (button.dataset.search === "reset" || button.dataset.search === "broaden") {
        input.value = currentFilters().base;
        applied = [];
        scope = "all";
        site = siteControl.value = "";
        localPages = undefined;
        resetSelection();
        update();
        input.focus();
      } else if (button.dataset.searchResult) {
        const row = rows.find(hit => hit.key === button.dataset.searchResult);
        if (row?.local && !row.suggested) { active = row.key; activate(row); } else select(row,true);
      } else if (button.dataset.retry) update(button.dataset.retry === "records" ? undefined : button.dataset.retry,true,more.includes(button.dataset.retry));
      else if (button.dataset.search === "clear") { input.value = ""; resetSelection(); update(); input.focus(); }
      else if (button.dataset.search === "back") back();
      else if ((button.dataset.search === "open" || button.dataset.searchPage) && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        // Closing the sheet detaches this anchor before the click reaches
        // the global Settings link handler. Navigate exactly once.
        event.stopPropagation();
        const row = button.dataset.searchPage ? localPage(button.dataset.searchPage) : rows.find(hit => hit.key === active);
        if (row) void openSearchHit(row,state());
      }
    });
    form.addEventListener("keydown", event => {
      cancelHover();
      if (event.isComposing) return;
      if (!panel.hidden && event.key === "Escape") {
        event.preventDefault();
        toggleFilters(false);
        filterButton.focus();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        toggleFilters(false);
        if (detailOpen && searchMobile.matches) back();
        input.focus();
        input.select();
        return;
      }
      if (!panel.hidden) return;
      if (event.altKey && event.key.toLowerCase() === "f" && !searchMobile.matches) {
        event.preventDefault();
        toggleFilters(true);
        return;
      }
      if (event.key === "Enter" && event.target === input) {
        event.preventDefault();
        const row = rows.find(row => row.key === active);
        if (!event.repeat && fullQuery() && (!pending || row?.local && !row.action && !row.suggested)) activate(row);
        return;
      }
      if (event.key === "Escape" && detailOpen && searchMobile.matches) { event.preventDefault(); back(); return; }
      if (event.key === "Enter" && !searchMobile.matches && results.contains(event.target)) {
        const row = rows.find(hit => hit.key === event.target.dataset.searchResult);
        if (row && row.key === active) {
          event.preventDefault();
          if (!event.repeat) void openSearchHit(row,state());
        }
        return;
      }
      if (!["ArrowDown","ArrowUp"].includes(event.key) || !(event.target === input || event.target.dataset.searchResult) || !rows.length) return;
      event.preventDefault();
      const index = event.target === input ? (event.key === "ArrowDown" ? -1 : 0) : rows.findIndex(row => row.key === event.target.dataset.searchResult);
      const row = rows[(index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length];
      select(row);
      findButton(row.key)?.focus();
    });
    const privacy = new MutationObserver(() => {
      blockedAmount = false;
      if (hidden()) {
        if (amountQuery(input.value)) input.value = "";
        applied = applied.filter(item => item.key !== "total");
        input.defaultValue = "";
        if (!panel.hidden) { toggleFilters(false); input.focus(); }
        minField.value = maxField.value = "";
      }
      if (hidden() && document.activeElement?.dataset.searchPrefix === "£") input.focus();
      resetSelection();
      update();
    });
    privacy.observe(document.documentElement,{attributeFilter:["data-hide-figures"]});
    // Mobile Safari can shrink the visual viewport without resizing the layout viewport.
    const viewport = window.visualViewport;
    const sizeToKeyboard = () => {
      input.placeholder = searchMobile.matches ? "Search Admin" : "Search by name, reference, amount or task";
      if (!viewport || !searchMobile.matches || viewport.scale !== 1) {
        sheet.style.removeProperty("--search-height");
        sheet.style.removeProperty("--search-top");
        form.classList.remove("short-screen");
        return;
      }
      sheet.style.setProperty("--search-height",viewport.height + "px");
      sheet.style.setProperty("--search-top",viewport.offsetTop + "px");
      form.classList.toggle("short-screen", viewport.height <= 540);
    };
    viewport?.addEventListener("resize",sizeToKeyboard);
    viewport?.addEventListener("scroll",sizeToKeyboard);
    sizeToKeyboard();
    disposeSearch = () => {
      cancelHover(); clearTimeout(timer); request?.abort(); privacy.disconnect(); revision++;
      viewport?.removeEventListener("resize",sizeToKeyboard);
      viewport?.removeEventListener("scroll",sizeToKeyboard);
      sheet.style.removeProperty("--search-height");
      sheet.style.removeProperty("--search-top");
    };
    const savedSource = recordSources[saved.active?.split(":")[0]];
    update(undefined, !!saved.query, false, saved.expanded?.includes(savedSource) ? savedSource : "");
    input.focus({preventScroll:true});
  }
  function updateNav(root, content) {
    if (navMarkup.get(root) === content[RAW] && root.hasChildNodes()) return;
    const focused = document.activeElement;
    const key = root.contains(focused) ? ["data-go", "data-act", "data-id"]
      .filter(attr => focused.hasAttribute(attr))
      .map(attr => `[${attr}="${CSS.escape(focused.getAttribute(attr))}"]`).join("") : "";
    navMarkup.set(root, content[RAW]);
    put(root, content);
    const next = key ? root.querySelector(key) : null;
    if (next?.getClientRects().length) next.focus({ preventScroll: true });
  }
  /* Dashboard preferences affect presentation only. All permissions stay with the existing session. */
  const cardLabels = { orders:"Orders to fulfil", roasting:"Coffee to pack", people:"On shift", customers:"Outstanding" };
  const teamLabels = { orders:"Orders", roasting:"Roastery", people:"People", customers:"Customers" };
  const preferenceKey = () => "sc.admin.dashboard." + S.me.id;
  function dashboardPreferences() {
    let saved;
    try { saved = JSON.parse(localStorage.getItem(preferenceKey())); } catch {}
    const hide = Object.keys(cardLabels).filter(key => Array.isArray(saved?.hide) && saved.hide.includes(key));
    return {
      focus:Object.hasOwn(cardLabels, saved?.focus) ? saved.focus : "",
      hide:hide.length === Object.keys(cardLabels).length ? [] : hide, schedule:saved?.schedule !== false,
      theme:["light","dark"].includes(saved?.theme) ? saved.theme : "system",
    };
  }
  function setAppearance(theme) {
    if (theme === "system") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.dataset.theme = theme;
  }
  let bellRequest, inboxPrivacy, seenAlerts = new Set();
  function resetDashboard() {
    bellRequest?.abort(); seenAlerts.clear();
    S.sickNew = 0; S.extraPending = 0; S.attention = 0; S.invoiceAttention = 0;
    for (const bell of document.querySelectorAll(".admin-bell")) bell.setAttribute("aria-label","Notifications");
    $("#adminMenu").title = "";
    $("#adminMenu").removeAttribute("aria-description");
    $("#menuCount").replaceChildren();
    for (const label of document.querySelectorAll(".admin-unread")) { label.hidden = true; label.textContent = ""; }
    setAppearance("system");
  }
  const panelTitle = title => html`<header class="account-sheet-header admin-panel-title"><h2 id="sheetTitle">${title}</h2>
    <button class="btn soft" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></header>`;
  function sideShortcuts() {
    const { pages, selected } = overviewShortcuts();
    const entries = selected.map(id => pages.get(id)).filter(Boolean);
    if (!entries.length) return html`<div class="side-group side-shortcuts"><button type="button" class="nav" id="sideShortcuts" data-act="admin-shortcuts" aria-haspopup="dialog">${svg("star")}Add shortcuts</button></div>`;
    return html`<div class="side-group side-shortcuts">
      <button class="side-label" type="button" id="sideShortcuts" data-act="admin-shortcuts" aria-haspopup="dialog" aria-label="Edit shortcuts">Shortcuts ${svg("pen")}</button>
      ${entries.map(p => html`<a class="nav" href="${p.href || p.route}">${svg(p.icon)}${p.title}</a>`)}
    </div>`;
  }
  function notificationRows() {
    const rows = overviewUI?.priorities?.(cache.overview) || [];
    const notices = new Map();
    for (const entry of rows) {
      const a = entry.action;
      // Do not key read state by the formatted balance or a ticking countdown.
      const title = /[£€$]|\bGBP\b/i.test(entry.title) ? "Figures hidden" : entry.title;
      const identity = entry.dismiss || entry.id || JSON.stringify([a.href,a.go,a.act,a.id,title,entry.at]);
      const key = JSON.stringify([identity,entry.total,entry.status,entry.tone,entry.at]);
      if (!notices.has(identity)) notices.set(identity, {...entry, key});
    }
    if (S.sickNew && !rows.some(r => r.action.go === "sickness" || r.dismiss?.startsWith("sickness:"))) {
      notices.set("sick", {title:plural(S.sickNew,"new sickness form"),icon:"heart",action:{go:"sickness"},key:"sick-"+S.sickNew});
    }
    // Extra hours claims waiting (src/rota/extraHours.ts), when the Overview hasn't listed them yet.
    if (S.extraPending && !rows.some(r => String(r.id || "").startsWith("ov-extra-"))) {
      notices.set("extra", {title:plural(S.extraPending,"extra hours claim")+" to approve",icon:"clock",action:{href:"#schedule/requests"},key:"extra-"+S.extraPending});
    }
    if (S.locked && !rows.some(r => r.action.go === "security" || r.action.href === "#settings/security")) {
      notices.set("locked", {title:plural(S.locked,"locked account"),icon:"lock",action:{href:"#settings/security"},key:"locked-"+S.locked});
    }
    return [...notices.values()];
  }
  function renderBell() {
    const list = notificationRows();
    const count = list.filter(r => !seenAlerts.has(r.key)).length;
    for (const bell of document.querySelectorAll(".admin-bell")) {
      bell.setAttribute("aria-label",count ? `Notifications, ${count} unread` : "Notifications");
      const label = bell.querySelector(".admin-unread");
      label.hidden = !count; label.textContent = count > 99 ? "99+" : String(count);
    }
  }
  function showInbox(opener, unreadOnly = false) {
    const entries = notificationRows();
    seenAlerts = new Set(entries.map(row => row.key).filter(id => seenAlerts.has(id)));
    renderBell();
    const unread = entries.length - seenAlerts.size;
    const filter = unreadOnly && unread > 0;
    openSheet(html`${panelTitle("Notifications")}
      <div class="admin-notice-heading">
        <p role="status">${unread} unread · ${entries.length} open</p>
        ${unread ? html`<button class="btn soft sm" type="button" data-sheet="read">Mark all as read</button>` : ""}
      </div>
      ${unread && seenAlerts.size ? html`<div class="admin-notice-filter" role="group" aria-label="Filter notifications">
        <button type="button" data-sheet="all" aria-pressed="${!filter}">All</button>
        <button type="button" data-sheet="unread" aria-pressed="${filter}">Unread</button>
      </div>` : ""}
      <div class="menu admin-notices">${entries.map((row,i) => {
        const read = seenAlerts.has(row.key);
        if (filter && read) return "";
        return html`<button type="button" data-sheet="open" data-index="${i}">
          <span class="admin-menu-icon ${row.tone || ""}" aria-hidden="true">${svg(row.icon || "bell")}</span>
          <span class="admin-notice-copy"><b>${row.title}${row.total != null ? html` <span class="admin-total">${row.total}</span>` : ""}</b>
            ${row.detail ? html`<small>${row.detail}</small>` : ""}
            ${row.status ? html`<small class="admin-notice-state ${row.tone || ""}">${row.status}</small>` : ""}
          </span>
          ${read ? "" : html`<i><span class="sc-sr-only">Unread</span></i>`}${svg("chev")}
        </button>`;
      })}</div>
      ${entries.length ? "" : html`<p class="admin-inbox-empty">${svg("ok")}Nothing needs attention right now.</p>`}`, async (action,button) => {
      if (action === "read") {
        seenAlerts = new Set(entries.map(r => r.key));
        showInbox(opener); return;
      }
      if (action === "all" || action === "unread") {
        showInbox(opener,action === "unread");
        sheet.querySelector('[data-sheet="'+action+'"]')?.focus({preventScroll:true});
        return;
      }
      const row = entries[Number(button.dataset.index)];
      if (!row || action !== "open") return;
      seenAlerts.add(row.key);
      renderBell(); closeSheet();
      const a = row.action;
      if (a.href) { location.assign(a.href); return; }
      if (a.act === "overview-approvals" && S.page !== "overview") {
        saveRoute(); if (!await show("overview")) return;
      }
      await act(a.act || "go", a.id || a.go, opener);
    }, opener);
    // A keyboard privacy change can happen while a financial reminder is open.
    inboxPrivacy = new MutationObserver(() => {
      if (!S.me || !sheet.querySelector(".admin-notices")) return;
      const index = document.activeElement?.dataset.index;
      const scroll = sheet.scrollTop;
      showInbox(opener,filter);
      sheet.scrollTop = scroll;
      if (index) sheet.querySelector('[data-index="'+index+'"]')?.focus({preventScroll:true});
    });
    inboxPrivacy.observe(document.documentElement,{attributeFilter:["data-hide-figures"]});
  }
  function editDashboard(opener, themeOnly) {
    const prefs = dashboardPreferences();
    openSheet(html`${panelTitle(themeOnly ? "Theme" : "Personalise dashboard")}
      <form class="admin-preferences">
      <div class="admin-preferences-body">
      <label>Appearance<select name="theme">
        ${[["system","Use device setting"],["light","Light"],["dark","Dark"]].map(([id,text]) => html`<option value="${id}" ${prefs.theme===id?raw("selected"):""}>${text}</option>`)}
      </select></label>
      ${themeOnly ? "" : html`<label>Show first on Today<select name="focus">
        <option value="">All hubs</option>
        ${Object.entries(teamLabels).map(([key,label]) => html`<option value="${key}" ${prefs.focus===key?raw("selected"):""}>${label}</option>`)}
      </select></label><p class="admin-preferences-hint">Urgent work always comes first.</p>
      <fieldset><legend>Summary cards</legend>
        ${Object.entries(cardLabels).map(([key,label]) => html`<label><input type="checkbox" name="cards" value="${key}" ${prefs.hide.includes(key)?"":raw("checked")}>${label}</label>`)}
        <label><input type="checkbox" name="schedule" ${prefs.schedule?raw("checked"):""}>Today’s schedule</label>
      </fieldset>`}
      </div>
      <footer class="admin-preferences-actions">
        <p role="alert" hidden></p>
        <div class="row">${themeOnly ? html`<button type="button" class="btn soft" data-sheet="close">Cancel</button>` :
          html`<button type="button" class="btn soft" data-sheet="shortcuts">Save &amp; edit shortcuts</button>`}
          <button class="btn" type="submit">${themeOnly ? "Save theme" : "Save dashboard"}</button></div>
      </footer>
      </form>`, async (action) => {
        const form = sheet.querySelector("form");
        const values = new FormData(form);
        const error = text => { const message = form.querySelector('[role="alert"]'); message.hidden=false; message.textContent=text; };
        if (!themeOnly) {
          const visible = values.getAll("cards");
          if (!visible.length) return error("Choose at least one summary card.");
          prefs.hide = Object.keys(cardLabels).filter(id => !visible.includes(id));
          prefs.focus = values.get("focus"); prefs.schedule = values.has("schedule");
        }
        prefs.theme = values.get("theme");
        try { localStorage.setItem(preferenceKey(), JSON.stringify(prefs)); }
        catch { return error("This browser couldn’t save your settings."); }
        closeSheet(); setAppearance(prefs.theme);
        const owner = S.me;
        const revision = sheetVersion, route = location.hash;
        if (!themeOnly && S.page === "overview") await reload();
        if (!S.me || S.me !== owner || !scrim.hidden || revision !== sheetVersion || route !== location.hash) return;
        if (action === "shortcuts") await dashboardAction("admin-shortcuts",opener);
        else toast("Preferences saved");
      },opener);
  }
  function newActions() {
    const items = [
      ["wholesale","order","New order","parcel","#wholesale/orders/new"],
      ["crm","customer","New customer","shop","#crm/customers/new"],
      ["roasting","roast","Log a roast","coffee"],
      ["roasting","lot","Add green lot","bag"],
      ["schedule","shift","Add shift","cal","#schedule/week/"+londonToday()+"/add"],
      ["schedule","leave","Request leave","clock","#schedule/leave/request"],
      ["schedule","member","Add person","user"]
    ];
    return items.sort(([a],[b]) => Number(b===activeTab()) - Number(a===activeTab()));
  }
  async function openEditor(key) {
    const owner = S.me;
    if (!owner || owner.role !== "admin") return;
    const roast = key === "roast" || key === "lot";
    const page = roast ? "roasting" : "people";
    if (S.page !== page || $("#main").getAttribute("aria-busy") === "true") {
      saveRoute();
      const ok = await show(page, {focusContent:true});
      if (!ok || S.me !== owner || S.page !== page || !scrim.hidden) return;
    }
    const name = roast ? key === "roast" ? "rh-log" : "rh-add" : "add";
    if (roast && roasting) return act(name, "", $("#main"));
    const trigger = $("#main").querySelector(`[data-act="${name}"]:not([data-id])`);
    if (!trigger || trigger.disabled) return toast("This action is unavailable. Check the workspace before trying again.");
    await act(name,trigger.dataset.id,trigger);
  }
  async function dashboardAction(name, opener) {
    const owner = S.me;
    if (!owner || owner.role !== "admin" || !scrim.hidden) return;
    if (name === "admin-new") {
      openSheet(html`${panelTitle("New")}<div class="menu admin-create">
        ${newActions().map(([hub,key,label,icon,href]) => {
          const item = html`<span class="admin-menu-icon ${hub}">${svg(icon)}</span><b>${label}</b><small>${PAGE_LABELS.get(hub)}</small>${svg("chev")}`;
          return href ? html`<a href="${href}">${item}</a>` : html`<button type="button" data-sheet="${key}">${item}</button>`;
        })}
        </div>`, key => { closeSheet(); return openEditor(key); }, opener);
      return;
    }
    if (name === "admin-personalise" || name === "admin-theme") return editDashboard(opener,name==="admin-theme");
    if (name === "admin-reports") {
      openSheet(html`${panelTitle("Reports")}<div class="menu admin-reports">
        ${reports.map(([id,title,icon]) => html`<a href="#${id}">${svg(icon)}${title}</a>`)}
        </div>`, null, opener);
      return;
    }
    if (name !== "admin-notifications" && name !== "admin-shortcuts") return;
    const notices = name === "admin-notifications";
    const route = location.hash;
    const controller = bellRequest = new AbortController();
    openSheet(html`${panelTitle(notices ? "Notifications" : "My shortcuts")}<p role="status">Loading…</p>`,null,opener);
    const revision = sheetVersion;
    const current = () => S.me === owner && location.hash === route && !controller.signal.aborted &&
      !scrim.hidden && sheetVersion === revision;
    try {
      if (!await loadSection("overview",current) || !current()) return;
      if (!notices) return overviewUI.editShortcuts(opener);
      const d = await readOverview(controller.signal);
      if (!current()) return;
      cache.overview = d;
      if (S.locked !== d.stats.people.locked) {
        S.locked = d.stats.people.locked;
        updateBadge("settings");
      }
      showInbox(opener);
    } catch (error) {
      if (current()) openSheet(html`${panelTitle(notices?"Notifications":"My shortcuts")}<p role="alert">${error.message}</p>
        <button class="btn" type="button" data-sheet="retry">Try again</button>`, () => { closeSheet(); return dashboardAction(name,opener); },opener);
    }
  }


  function navBadge(id) {
    const count = id === "settings" ? S.locked : id === "sickness" && S.page !== "sickness" ? S.sickNew : id === "schedule" ? S.extraPending :
      id === "overview" ? S.attention : id === "payment-hub" ? S.invoiceAttention : 0;
    if (!count) return html``;
    const description = id === "settings" ? plural(count, "account") + " locked" : id === "schedule" ? plural(count, "extra hours claim") + " to approve" :
      id === "overview" ? plural(count, "item") + " to see" : id === "payment-hub" ? plural(count, "invoice item") + " to see" : plural(count, "new sickness form");
    return html`<span class="badge" aria-label="${description}">${count > 99 ? "99+" : count}</span>`;
  }
  function renderNav() {
    if (!S.me) return;
    const today = londonToday();
    const tab = activeTab();
    const currentFor = id => S.page === id ? "page" : tab === id ? "location" : "false";
    const pageTitle = PAGE_LABELS.get(tab);
    const detail = tab === S.page ? "" : S.page === "consumer" ? "Online" :
      S.page === "payment-hub" && tab === "schedule" ? "Payroll" : PAGE_LABELS.get(S.page);
    $("#workspaceSection").textContent = detail ? pageTitle + " · " + detail : pageTitle;
    const mobileTitle = $("#mobileWorkspaceSection");
    if (mobileTitle) {
      mobileTitle.textContent = S.page === "reliability" ? "Reliability" : pageTitle;
      mobileTitle.hidden = S.page === "overview";
    }
    const workspaceDate = $("#workspaceDate");
    workspaceDate.hidden = S.page === "overview";
    workspaceDate.dateTime = today;
    workspaceDate.textContent = isoShort(today);
    $("#workspaceContext").hidden = false;
    const sideButton = ([id, title, icon]) => {
      if (id === "people") title = "Team";
      if (id === "reliability") title = "Reliability";
      if (id === "crm" && S.page === "crm") return html`<div class="nav-customers"><button class="nav" type="button" data-go="crm" aria-current="location" aria-expanded="${String(customersExpanded)}" aria-controls="crmSidebarHost">${svg(icon)}${title}</button><div id="crmSidebarHost" ${customersExpanded ? "" : raw("hidden")}></div></div>`;
      if (id !== "wholesale" || initializedSections.has("wholesale") && !wholesale) return html`<button class="nav" type="button" data-go="${id}" aria-current="${currentFor(id)}">${svg(icon)}${title}${navBadge(id)}</button>`;
      const current = S.page === "wholesale";
      return html`<div class="nav-wholesale">
        <div class="nav-wholesale-heading ${tab === id ? "is-current" : ""}">
          <button class="nav" type="button" data-go="wholesale" aria-current="${current && wholesaleExpanded ? "location" : currentFor(id)}">${svg(icon)}${title}</button>
          <button class="nav-wholesale-toggle" type="button" data-act="wh-sidebar-toggle" aria-expanded="${String(wholesaleExpanded)}" aria-controls="wholesaleSubnav" aria-label="${wholesaleExpanded ? "Collapse" : "Expand"} Wholesale sections">${svg("chev")}</button>
        </div>
        <div id="wholesaleSubnav" class="nav-wholesale-subnav" role="group" aria-label="Wholesale sections" ${wholesaleExpanded ? "" : raw("hidden")}>${wholesale?.navigation({ active: current }) || (wholesaleExpanded ? html`<span role="status">Loading sections…</span>` : "")}</div>
      </div>`;
    };
    const tools = NAV_GROUPS.flatMap(([, entries]) => entries).filter(([id]) => !TABS.some(([tab]) => tab === id));
    updateNav($("#sideNav"), html`<div class="side-group primary-hubs">${TABS.map(sideButton)}</div>
      ${sideShortcuts()}
      <div class="side-group extra-tools" role="group" aria-label="Other tools">
        <p class="side-label">Tools</p>
        <button class="nav" type="button" data-act="admin-reports">${svg("chart")}Reports</button>
        ${tools.filter(([id]) => id !== "settings").map(sideButton)}
        <button class="nav" type="button" data-act="admin-personalise">${svg("star")}Personalise</button>
        ${sideButton(["settings","Settings","tune"])}
      </div>`);
    const customerHost = $("#crmSidebarHost");
    if (customerHost && customerHost.firstElementChild !== (customerSidebar || null)) {
      customerHost.replaceChildren(...(customerSidebar ? [customerSidebar] : []));
    }
    updateNav($("#tabBar"), html`${TABS.map(([id, title, icon]) => html`
      <button type="button" data-go="${id}" aria-current="${currentFor(id)}">
        ${svg(icon)}<span class="tab-label">${title}</span>${id === "schedule" || id === "overview" ? navBadge(id) : ""}
      </button>`)}`);
    const sick = S.page === "sickness" ? 0 : S.sickNew;
    const menuTotal = S.locked + sick + S.extraPending + S.invoiceAttention;
    const summary = [S.locked && plural(S.locked,"locked account"), sick && plural(sick,"new sickness form"), S.extraPending && plural(S.extraPending,"extra hours claim") + " to approve",
      S.invoiceAttention && plural(S.invoiceAttention,"invoice item") + " to see"].filter(Boolean).join(", ");
    put($("#menuCount"), html`${menuTotal ? html`<span class="badge" aria-label="${summary}">${menuTotal > 99 ? "99+" : menuTotal}</span>` : ""}`);
    if (summary) $("#adminMenu").setAttribute("aria-description",summary);
    else $("#adminMenu").removeAttribute("aria-description");
    $("#adminMenu").setAttribute("aria-current", S.page === "more" ? "page" : "false");
    renderBell();
    wholesale?.syncNavigation(desktopNav.matches, S.page === "wholesale", S.page === "settings" && settingsTopic === "carrier-checks");
    if (S.page === "settings") settingsUI?.updateSecurity();
  }
  function updateBadge(id) {
    renderNav();
    // Keep the More buttons, focus and any open dialog intact while counts change.
    const button = S.page === "more" && $(`#main .more-link[data-go="${id}"]`);
    if (button) {
      button.querySelector(".badge")?.remove();
      button.insertAdjacentHTML("beforeend",navBadge(id)[RAW]);
    }
  }
  async function refreshSick() {
    const owner = S.me;
    try {
      const count = S.page === "sickness" ? 0 : (await api("GET", "/api/admin/sickness/new")).count;
      if (!owner || S.me !== owner || count === S.sickNew || S.page === "sickness") return;
      S.sickNew = count;
      updateBadge("sickness");
    } catch (e) { /* keep the last count */ }
  }
  // Extra hours claims waiting for approval: a count beside People until each is decided.
  async function refreshExtra() {
    const owner = S.me;
    try {
      const count = (await api("GET", "/api/admin/extra-hours/pending")).count;
      if (!owner || S.me !== owner || count === S.extraPending) return;
      S.extraPending = count;
      updateBadge("schedule");
    } catch (e) { /* keep the last count */ }
  }
  // Today: everything in Needs attention; Payment Hub: its invoice items (CLAUDE.md, attention bubbles).
  const invoiceItem = ({ title = "", action: { href = "", act, id } = {} }) => /invoice/i.test(title) || /^#payment-hub(\/invoices|\?tool=automatic)/.test(href) ||
    href === "#wholesale/invoices" || act === "overview-wholesale" && /^invoice/.test(id);
  async function refreshAttention(data) {
    const owner = S.me;
    try {
      if (!data && (!overviewUI || !cache.overview)) return;
      data ||= await readOverview(new AbortController().signal);
      if (S.me !== owner) return;
      const rows = overviewUI.priorities(data), invoices = rows.filter(invoiceItem).length;
      if (rows.length === S.attention && invoices === S.invoiceAttention) return;
      S.attention = rows.length; S.invoiceAttention = invoices;
      updateBadge("overview"); updateBadge("payment-hub");
    } catch (e) {}
  }
  async function refreshBadge() {
    refreshSick();
    refreshExtra();
    refreshAttention();
    const owner = S.me;
    try {
      const count = (await api("GET", "/api/admin/security")).locked.length;
      if (!owner || S.me !== owner || count === S.locked) return;
      S.locked = count;
      updateBadge("settings");
    } catch (e) { /* keep the last count */ }
  }

  let settingsTopic = "", settingsSite = "";
  let seq = 0, routeEntry = 0, consumerTool = "", toolSession, leavingTool, pageRequest, crmDispose, paymentHubSyncDispose;
  let mountedRouteEntry;
  function closeConsumerTool() {
    toolSession?.destroy();
    toolSession = undefined;
    consumerTool = "";
  }
  const routeSnapshots = new Map();
  function crmRoute({ section, view, query = "" }) {
    const params = new URLSearchParams(query);
    const get = (key, pattern) => { const value = params.get(key); return value && pattern.test(value) ? value : undefined; };
    const followupStatus = /^(ready|held|upcoming)$/;
    const followupCategory = /^(orders|care|support|billing|access)$/;
    const queuePage = get("page", /^(?:[2-9]|[1-9]\d{1,7})$/);
    if (section === "customers") {
      let customerId;
      try { if (view) customerId = decodeURIComponent(view); } catch { /* Open the directory for a malformed account link. */ }
      const from = get("from", /^(today|followups|intelligence)$/);
      return { section, customerId, task: from === "intelligence" ? get("task", /^new$/) : undefined, item: get("item", /^(?:[0-9a-f-]{36}|HELP-[A-Z0-9-]{1,80})$/i),
        tab: get("tab", /^(overview|coffee|billing|people|onboarding|service|preferences|history)$/),
        order: get("order", /^WS-[a-f0-9]{32}$/i), branch: get("branch", /^[a-z0-9_-]{1,80}$/i),
        from, source: get("source", /^(wholesale|consumer)$/),
        status: get("status", customerId && from === "followups" ? followupStatus : /^(pending|active|disabled|declined|none|overdue)$/),
        category: get("category", followupCategory), queuePage: from === "followups" ? queuePage : undefined };
    }
    if (section === "drafts") return { section, segmentId: /^[a-z0-9-]{1,80}$/.test(view || "") ? view : undefined };
    if (section === "followups") return {section, category:get("category", followupCategory), status:get("status", followupStatus), queuePage};
    return { section: ["intelligence", "segments", "drafts", "messages", "activity", "health", "settings"].includes(section) ? section : "today" };
  }
  const workPaths = new Map([["all","open"],["packing","prepare"],["dispatch","ready"],["attention","attention"],["history","history"]]);
  const hubViews = new Set(["invoices", "payments", "reconciliation"]);
  const wholesaleOrderId = /^WS-[A-F0-9]{32}$/;
  const legacyHubViews = new Map([["collections", "invoices"], ["accounts", "invoices"], ["billing", "invoices"], ["invoice", "invoices"], ["payroll", "reconciliation"], ["tabs", "invoices"]]);
  let paymentHubRoute;
  function hubRoute(section, query, legacy = false) {
    const params = new URLSearchParams(query);
    if (section === "collections" && !params.has("queue")) params.set("queue", "overdue");
    if (section === "accounts") params.set("tool", params.has("customer") ? "account" : "accounts");
    if (section === "tabs") params.set("tool", "tabs");
    if (section === "payroll") params.set("tool", "payroll");
    const view = legacyHubViews.get(section) ?? (hubViews.has(section) ? section : legacy && params.size ? "invoices" : "today");
    return {view, query: params.toString()};
  }
  function hubHash({view, query} = hubRoute()) {
    return "#payment-hub" + (hubViews.has(view) ? "/" + view : "") + (query ? "?" + query : "");
  }
  function routeHash(wholesaleRoute, crm, consumerSection = consumer?.currentSection(), orderReference = consumer?.currentOrderReference?.()) {
    if (S.page === "settings") return "#settings" + (settingsTopic ? "/" + settingsTopic : "") + (settingsSite ? "?site=" + settingsSite : "");
    if (S.page === "roasting" && S.roastRecord) return S.roastRecord;
    if (S.page === "schedule" && S.scheduleRoute) return "#schedule/" + S.scheduleRoute;
    if (S.page === "people" && S.peopleRouteId) return "#people?person=" + S.peopleRouteId;
    if (S.page === "payment-hub") return hubHash(paymentHubRoute);
    if (S.page === "crm") {
      const target = crm ?? crmRoute(parseRoute());
      const { section, customerId, segmentId } = target;
      const id = customerId || segmentId;
      const params = new URLSearchParams();
      for (const key of ["item","tab","order","branch","from","source","status","category","task"]) {
        if (target[key]) params.set(key, target[key]);
      }
      if (target.queuePage) params.set("page", target.queuePage);
      return section === "today" ? "#crm" : "#crm/" + section + (id ? "/" + encodeURIComponent(id) : "") + (params.size ? "?" + params : "");
    }
    if (consumerTool) return "#consumer/" + consumerTool;
    if (S.page === "consumer" && consumerSection === "orders" && /^SC-[A-F0-9]{8}$/.test(orderReference || "")) {
      return "#consumer/orders?order=" + orderReference;
    }
    if (S.page === "consumer" && ["contacts", "customers", "orders", "support", "diagnostics"].includes(consumerSection)) return "#consumer/" + consumerSection;
    if (S.page !== "wholesale") return "#" + S.page;
    const section = wholesaleRoute?.section || wholesale?.currentSection() || "orders";
    if (section === "customers" && wholesaleRoute?.view === "new") return "#wholesale/customers/new";
    if (section === "customers" && (wholesaleRoute?.view === "tools" || !wholesaleRoute && wholesale?.customerToolsActive?.())) return "#wholesale/customers/tools";
    const view = section === "royal-mail" && (wholesaleRoute?.view || wholesale?.currentShippingView());
    if (section === "royal-mail" && (!view || view === "queue" || view === "collection")) return "#wholesale/orders/" + (view === "collection" ? "handover" : "postal");
    if (section === "orders") {
      if (wholesaleRoute?.view === "new") return "#wholesale/orders/new";
      if (wholesaleOrderId.test(wholesaleRoute?.order || "")) return "#wholesale/orders?order=" + wholesaleRoute.order;
      if (workPaths.has(wholesaleRoute?.view)) return "#wholesale/orders/" + wholesaleRoute.view;
      if (!wholesaleRoute && /^#wholesale\/orders\?order=WS-[A-F0-9]{32}$/.test(location.hash)) return location.hash;
      const prefix = "#wholesale/orders/";
      const path = location.hash.startsWith(prefix) && location.hash.slice(prefix.length);
      if (!wholesaleRoute && workPaths.has(path) && workPaths.get(path) === wholesale?.currentWorkStage()) return location.hash;
    }
    return "#wholesale/" + section + (view && view !== "queue" ? "/" + view : "");
  }
  function updatePeopleRoute(id) {
    if (!S.peopleRouteId) return;
    S.peopleRouteId = id || "";
    const hash = routeHash();
    history.replaceState({...history.state,adminRoute:hash},"",hash);
    saveRoute();
  }
  function peoplePaneOffsets() {
    if (!splitPeople.matches || S.page !== "people") return;
    return new Map([...document.querySelectorAll("#main [data-people-pane]")]
      .map(pane => [pane.dataset.peoplePane, pane.scrollTop]));
  }
  function saveRoute() {
    if (!history.state?.adminEntry) return;
    routeSnapshots.set(history.state.adminEntry, {
      hash: location.hash,
      wholesale: wholesale?.workspaceState(), paymentHub: S.page === "payment-hub" ? paymentHub?.paymentHubState() : undefined,
      open: S.open, filter: S.filter, q: S.q, peoplePanes: peoplePaneOffsets(),
      feed: S.feed, fq: S.fq, from: S.activityFrom, to: S.activityTo, scroll: window.scrollY, consumerSection: consumer?.currentSection(),
    });
    if (routeSnapshots.size > 60) routeSnapshots.delete(routeSnapshots.keys().next().value);
  }
  // Only known People destinations can be opened in the shared planner. Never
  // pass an arbitrary URL, query string or free text into another document.
  function schedulePath(value) {
    if (!value || value.length > 200) return "";
    if (/^(?:training|requests|hours|swaps|mine|more|profile|(?:sick|avail)(?:\/[\w-]{1,100})?|leave-admin|leave(?:\/request)?|settings(?:\/[\w-]{1,100})?)$/.test(value)) return value;
    if (value === "week" || /^hours\/month\/\d{4}-(?:0[1-9]|1[0-2])$/.test(value)) return value;
    const date = day => Number.isFinite(Date.parse(day)) && new Date(day).toISOString().startsWith(day);
    const hours = /^hours\/(?:week|pay-week)\/(\d{4}-\d{2}-\d{2})$/.exec(value);
    if (hours) return date(hours[1]) && new Date(hours[1]).getUTCDay() === 1 ? value : "";
    const week = /^week\/(\d{4}-\d{2}-\d{2})(?:\/(?:publish|add|fortnight|shift\/[\w-]{1,100}))?$/.exec(value);
    if (week) return date(week[1]) ? value : "";
    // A staffing gap carries its shift times and the fortnight to return to.
    const day = /^day\/[\w-]{1,100}\/(\d{4}-\d{2}-\d{2})(?:\/(?:[01]\d|2[0-3]):[0-5]\d-(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)\/(\d{4}-\d{2}-\d{2}))?$/.exec(value);
    return day && date(day[1]) && (!day[2] || date(day[2])) ? value : "";
  }
  function parseRoute(hash = location.hash) {
    const [path, query] = hash.slice(1).split(/\?(.*)/s);
    const [page, section, view, record] = path.split("/");
    if (page === "roasting") return { page, roastRecord: ["batch","lot","coffee"].some(key => safeRecordRoutes[key].test(hash)) ? hash : "" };
    if (page === "schedule") return { page, scheduleRoute: schedulePath(path.slice(9)) };
    if (page === "people" || page === "settings" && section === "sites") {
      const params = new URLSearchParams(query);
      const id = params.get(page === "people" ? "person" : "site");
      if (/^[\w-]{1,100}$/.test(id || "")) return {page,section,...(page === "people" ? {peopleRecord:id} : {site:id})};
    }
    if (page === "payment-hub") return {page, paymentHubRoute: hubRoute(section, query)};
    if (["invoicing", "invoices", "invoice", "payments", "billing", "payroll"].includes(page)) {
      return {page: "payment-hub", paymentHubRoute: hubRoute(section || (page === "invoicing" || page === "invoices" ? undefined : page), query, true)};
    }
    if (formerPages.has(page)) return {page:"settings", section:formerPages.get(page)};
    if (page === "crm" && section === "settings") return {page:"settings", section:"crm"};
    if (page === "consumer" && section === "collection") return {page:"settings", section:"collection"};
    if (page === "wholesale") {
      if (["invoices", "invoicing", "tabs", "payments", "billing"].includes(section)) {
        if (view === "accounts" && /^[A-Za-z0-9_-]{1,100}$/.test(record || "")) {
          const params = new URLSearchParams(query);
          params.set("customer", record);
          return {page: "payment-hub", paymentHubRoute: hubRoute("accounts", params)};
        }
        if (section === "invoices" && (/^[0-9]+$/.test(view || "") || wholesaleOrderId.test(view || ""))) {
          const params = new URLSearchParams(query);
          params.set(wholesaleOrderId.test(view) ? "order" : "invoice", view);
          return {page: "payment-hub", paymentHubRoute: hubRoute("invoices", params)};
        }
        const target = section === "invoices" || section === "invoicing" ? view : section;
        return {page: "payment-hub", paymentHubRoute: hubRoute(target, query, true)};
      }
      if (section === "insights" && ["accounting", "sales", "data", "export"].includes(view)) {
        const params = new URLSearchParams(query);
        params.set("tool", view === "accounting" ? "accounting" : "sales");
        return {page: "payment-hub", paymentHubRoute: hubRoute("reconciliation", params)};
      }
      if (section === "orders" && (view === "postal" || view === "handover")) return {page,section:"royal-mail",view:view==="handover"?"collection":"queue"};
      if (section === "orders") {
        const order = new URLSearchParams(query).get("order") || "";
        if (wholesaleOrderId.test(order)) return {page,section,order};
      }
      if (section === "bike-courier") return {page:"settings", section:"bike-courier"};
      if (section === "royal-mail" && (view === "settings" || view === "checks")) return {page:"settings", section:view === "checks" ? "carrier-checks" : "royal-mail"};
    }
    const references = page === "consumer" && section === "orders" ? new URLSearchParams(query).getAll("order") : [];
    const consumerOrder = references.length === 1 && /^SC-[A-F0-9]{8}$/.test(references[0]) ? references[0] : undefined;
    return { page: PAGE_LABELS.has(page) ? page : "overview", section, view, query, consumerOrder };
  }
  function startupRoute() {
    if (new URLSearchParams(location.search).get("quickbooks") === "review") {
      return { page: "settings", section: "quickbooks", quickbooksReview: true };
    }
    return parseRoute();
  }
  function preloadRoute({ page, section, view, paymentHubRoute: hub }) {
    const group = sectionGroups[page];
    if (group) window.SCAdminAssets.preload(group);
    if (page === "settings") {
      for (const asset of settingAssets(section)) window.SCAdminAssets.preload(asset);
    }
    if (page === "payment-hub") {
      window.SCAdminAssets.preload("wh-invoices");
      const tool = new URLSearchParams(hub?.query).get("tool");
      if (tool === "tabs") window.SCAdminAssets.preload("wh-tabs");
      if (tool === "payroll") window.SCAdminAssets.preload("hub-payroll");
      if (tool === "sales" || tool === "accounting") window.SCAdminAssets.preload("wh-insights");
      if (tool === "account-emails") window.SCAdminAssets.preload("wh-customers");
    }
    const feature = page === "wholesale" && wholesaleFeature(section, view);
    if (feature) window.SCAdminAssets.preload(feature);
  }
  async function restoreRoute() {
    if (!S.me) return;
    const { page, section, view, query, consumerOrder, order, peopleRecord, roastRecord, site, scheduleRoute, paymentHubRoute: hub } = parseRoute();
    const snapshot = routeSnapshots.get(history.state?.adminEntry);
    const saved = snapshot?.hash === location.hash ? snapshot : undefined;
    if (saved) {
      if (page !== "wholesale" && page !== "payment-hub") wholesale?.restoreWorkspace(saved.wholesale);
      Object.assign(S, { open: saved.open, filter: saved.filter, q: saved.q, feed: saved.feed, fq: saved.fq, activityFrom: saved.from, activityTo: saved.to });
    }
    const dispatchFocus = history.state?.adminRoute === location.hash ? history.state?.dispatchFocus : undefined;
    const wholesaleRoute = page === "wholesale" ? { section: section || "orders", view: view || "queue", order, workspace: saved?.wholesale, dispatchFocus } : undefined;
    closeSheet();
    const search = searchBack.get(history.state?.adminEntry);
    const shown = await show(page, { fromHistory: true, peopleRecord, roastRecord, site, scheduleRoute, settingsSection:page === "settings" ? section : undefined, wholesaleRoute, paymentHubRoute: hub, paymentHubState: saved?.paymentHub, scroll: saved?.scroll, peoplePanes: saved?.peoplePanes, consumerSection: page === "consumer" ? section || saved?.consumerSection : undefined, consumerOrder, crm: page === "crm" ? crmRoute({section, view, query}) : undefined, focusContent: ["crm", "settings", "payment-hub", "system-health", "roasting"].includes(page) });
    if (shown !== false && search?.hash === location.hash && scrim.hidden) findPage(document.activeElement,search);
  }
  function selectWholesaleRoute(route) {
    if (route.workspace) wholesale.restoreWorkspace(route.workspace);
    const workStage = route.section === "orders" && workPaths.get(route.view);
    const newCustomer = route.section==="customers" && route.view==="new";
    if (route.section !== wholesale.currentSection() || !route.workspace && !workStage || route.section==="customers" && (route.view==="tools" || newCustomer)) {
      wholesale.selectSection(route.section, route.section==="customers" ? {...route.options,tools:route.view==="tools" || newCustomer} : route.options);
    }
    if (newCustomer) wholesale.openNewCustomer?.();
    if (workStage && !route.workspace) wholesale.selectWorkStage(workStage);
    if (route.order && !route.workspace) wholesale.selectOrder(route.order);
    if (route.section === "royal-mail" && route.view) wholesale.selectShippingView(route.view, { requestedOnly: route.requestedOnly });
    if (route.roastPlan) wholesale.openRoastPlan?.();
    if (route.view === "shops") wholesale.openInsightsView?.("shops");
  }
  let retryPage, plannerState;
  async function show(page, options = {}) {
    const { keepScroll, fromHistory, scroll, focusContent, consumerSection, seoProduct, wholesaleRoute, initial } = options;
    const owner = S.me;
    if (!owner) return false;
    const legacyTopic = formerPages.get(page);
    const nextPage = legacyTopic ? "settings" : PAGE_LABELS.has(page) ? page : "overview";
    const startingFocus = nextPage === "settings" ? document.activeElement : null;
    const nextTool = nextPage === "consumer" && ["editor", "products"].includes(consumerSection) ? consumerSection : "";
    if (nextTool && consumerTool === nextTool && $("#consumerToolWorkspace")) return true;
    if (consumerTool && consumerTool !== nextTool) {
      if (leavingTool) return false;
      leavingTool = true;
      try {
        if (toolSession && !await toolSession.canLeave()) {
          if (fromHistory) history.pushState({adminEntry: ++routeEntry}, "", routeHash());
          return false;
        }
        if (S.me !== owner) return false;
        closeConsumerTool();
      } finally { leavingTool = false; }
    }
    const finishTiming = keepScroll ? null : SC.pageTimer();
    const fromSettingsIndex = S.page === "settings" && !settingsTopic;
    if (nextPage === "settings") settingsTopic = legacyTopic || options.settingsSection || (keepScroll ? settingsTopic : "");
    else { settingsTopic = ""; settingsUI?.clear(); }
    if (!keepScroll) {
      settingsSite = settingsTopic === "sites" ? options.site || "" : "";
      S.peopleRouteId = options.peopleRecord || "";
      if (nextPage === "people" && S.peopleRouteId) Object.assign(S,{open:S.peopleRouteId,filter:"all",q:"",local:false});
    }
    crmDispose?.();
    crmDispose = undefined;
    paymentHubSyncDispose?.();
    paymentHubSyncDispose = undefined;
    customerSidebar = undefined;
    const crm = nextPage === "crm" ? options.crm || crmRoute(keepScroll ? parseRoute() : {}) : undefined;
    consumerTool = nextTool;
    if (nextPage !== S.page) {
      if ($(".app").classList.contains("sidebar-hidden")) setSidebar(true);
      wholesaleExpanded = nextPage === "wholesale";
      if (nextPage === "crm") customersExpanded = true;
    }
    // Batch selections and drafts belong only to this visit. The public code remains loaded.
    if (nextPage !== "roasting" && S.page === "roasting") leaveRoasting();
    plannerState?.dispose();
    plannerState = undefined;
    if (!keepScroll) S.roastRecord = nextPage === "roasting" ? options.roastRecord || "" : "";
    S.page = nextPage;
    const scheduleRoute = nextPage === "schedule" ? schedulePath(options.scheduleRoute) : "";
    S.scheduleRoute = scheduleRoute === "training" ? "" : scheduleRoute;
    if (nextPage === "sickness") S.sickNew = 0;
    if (nextPage === "payment-hub" && !keepScroll) paymentHubRoute = options.paymentHubRoute || hubRoute();
    const consumerOrder = options.consumerOrder || (keepScroll ? consumer?.currentOrderReference?.() : null);
    const hash = routeHash(wholesaleRoute, crm, consumerSection, consumerOrder);
    if (!keepScroll) {
      routeEntry = Math.max(routeEntry, Number(history.state?.adminEntry) || 0);
      const previous = history.state;
      const sameEntry = fromHistory && previous?.adminEntry && previous.adminRoute === location.hash;
      const entry = {...(sameEntry ? previous : {}), adminEntry: sameEntry ? previous.adminEntry : ++routeEntry, adminRoute:hash};
      if (!fromHistory && nextPage === "payment-hub" && /^#crm\/customers(?:[/?]|$)/.test(location.hash)) {
        entry.customerReturn = location.hash;
      }
      if (nextPage === "settings" && settingsTopic && (fromHistory ? history.state?.fromSettingsIndex : fromSettingsIndex)) entry.fromSettingsIndex = true;
      if (!fromHistory && location.hash !== hash && history.state?.adminEntry) history.pushState(entry, "", hash);
      else history.replaceState(entry, "", hash);
      mountedRouteEntry = entry.adminEntry;
    }
    renderNav();
    if (!keepScroll) requestAnimationFrame(revealNavigation);
    document.title = `${payrollRoute(S.page) ? "Payroll · People" : PAGE_LABELS.get(S.page)} · Strangers Coffee Admin`;
    const my = ++seq;
    const current = () => my === seq && S.me === owner;
    pageRequest?.abort();
    const controller = pageRequest = new AbortController();
    const reads = new Map(), warmed = new Set();
    let consumptionProof;
    const request = path => {
      if (!reads.has(path)) {
        const pending = (async () => {
          if (!current()) throw new Error("This page changed before it was loaded.");
          const result = path === pageReadPaths.overview
            ? await readOverview(controller.signal)
            : await api("GET", path, undefined, controller.signal);
          if (!current()) throw new Error("This page changed before it was loaded.");
          return result;
        })();
        // There may be an asset failure or a newer navigation before the view consumes this request.
        pending.catch(() => {});
        reads.set(path, pending);
      }
      return reads.get(path);
    };
    const warm = path => { warmed.add(path); request(path); };
    const read = async path => {
      // A role may have changed while the public module was loading. Consumers run after their assets.
      if (warmed.has(path) && !(await (consumptionProof ??= SC.ensureSession({ force: true, afterPending: true })))) {
        throw new Error("Couldn't verify your sign-in. Try again.");
      }
      if (!current()) throw new Error("This page changed before it was loaded.");
      return request(path);
    };
    retryPage = undefined;
    const main = $("#main");
    if (!keepScroll) {
      const inDirectory = nextPage === "settings" && settingsUI?.navigating(settingsTopic);
      if (!inDirectory) main.replaceChildren(SC.skeleton({ label: "Loading " + PAGE_LABELS.get(S.page) + "…", rows: 4 }));
      window.scrollTo(0, 0);
    }
    main.setAttribute("aria-busy", "true");
    try {
      // show() is entered only after a verified session. Route-specific work reuses this render's GETs.
      const primary = pageReadPaths[nextPage];
      if (primary && !initializedSections.has(nextPage) && !(nextPage === "people" && S.local && cache.peopleData)) warm(primary);
      if (initial && nextPage === "wholesale") {
        const section = wholesaleRoute.section;
        if (section === "orders") {
          const params = new URLSearchParams({ workspace: "1", fulfilment: "1" });
          const stage = workPaths.get(wholesaleRoute.view) || "open";
          if (wholesaleRoute.order) {
            params.set("q", wholesaleRoute.order);
          } else if (["prepare","ready"].includes(stage)) params.set("queue",stage);
          else params.set("status",stage);
          warm(orderListPath(params));
        } else if (Object.hasOwn(initialWholesaleReads, section)) {
          for (const path of initialWholesaleReads[section]) warm(path);
        }
      }
      // Cold bookmarks can fetch the exact first page while its code downloads.
      // A filter, company or detail link must use the module's scoped URL instead.
      if (initial && nextPage === "payment-hub" && !paymentHubRoute.query) {
        if (paymentHubRoute.view === "payments") warm(wholesaleRoot + "/quickbooks/receipts");
        if (paymentHubRoute.view === "invoices") {
          warm(wholesaleRoot + "/invoice-settings");
          warm(wholesaleRoot + "/invoices");
        }
      }
      if (initial && nextPage === "payment-hub" && paymentHubRoute.view === "today") {
        const params = new URLSearchParams(paymentHubRoute.query);
        const q = (params.get("q") || "").slice(0,120).trim();
        const recovery = params.get("recovery");
        const today = new URLSearchParams(q ? {q} : {});
        if (recovery) today.set("recovery", recovery);
        const receipts = new URLSearchParams({status:"decision"});
        if (q) receipts.set("q", q);
        for (const path of [wholesaleNavigation, wholesaleRoot + "/invoicing/today" + (today.size ? "?" + today : ""),
          wholesaleRoot + "/auto-invoicing", wholesaleRoot + "/quickbooks/receipts?" + receipts]) warm(path);
      }
      if (wholesaleRoute || nextPage === "payment-hub") preloadRoute({ page: nextPage, ...wholesaleRoute, paymentHubRoute });
      if (!await loadSection(nextPage, current)) return false;
      if (wholesaleRoute && wholesale) {
        selectWholesaleRoute(wholesaleRoute);
        const selectedHash = routeHash();
        if (location.hash === hash && selectedHash !== hash) history.replaceState({...history.state, adminRoute:selectedHash}, "", selectedHash);
      }
      if (consumerSection) consumer?.setSection(consumerSection, consumerOrder);
      if (nextPage === "settings") {
        if (options.settingsSearch) settingsUI.searchFor(options.settingsSearch);
        const valid = settingsUI.known(settingsTopic);
        if (valid !== settingsTopic) {
          settingsTopic = valid;
          history.replaceState(history.state, "", routeHash());
        }
        document.title = [settingsUI.title(valid), "Settings", "Strangers Coffee Admin"].filter(Boolean).join(" · ");
      }
      const view = nextTool && consumer ? consumer.toolView(nextTool)
        : nextPage === "payment-hub" ? await paymentHub.paymentHub(read, paymentHubRoute, {
          refresh: keepScroll, saved: options.paymentHubState, payroll: payrollView, peopleTabs: payrollRoute(nextPage) ? peopleUI.tabs("payroll") : null,
        })
        : await VIEWS[nextPage](read);
      if (!current()) return;
      const openDetails = keepScroll ? [...main.querySelectorAll("details[open][data-preserve-open]")].map(el => el.dataset.preserveOpen) : [];
      // Only restore the same result set and person. A different profile starts at its heading.
      if (nextPage==="consumer" && !nextTool && consumer?.currentSection()==="customers" && consumer.usesDirectory()) {
        return show("crm",{crm:{section:"customers",source:"consumer"},fromHistory:true,focusContent:true});
      }
      const peoplePanes = keepScroll ? peoplePaneOffsets() : options.peoplePanes;
      const settingsFocus = startingFocus && document.activeElement !== startingFocus && document.activeElement !== document.body
        ? document.activeElement : null;
      // An operator can start typing after a live refresh began. Capture the field just before replacement.
      const searchId = nextPage === "wholesale" ? "wq" : nextPage === "payment-hub" ? "wiSearch" :
        nextPage === "roasting" ? roasting?.refreshSearchId?.() : "";
      const activeSearch = keepScroll && searchId && document.activeElement?.id === searchId ? document.activeElement : null;
      const selection = activeSearch && [activeSearch.selectionStart, activeSearch.selectionEnd, activeSearch.selectionDirection];
      // A pending refresh can finish between opening Print and choosing an action.
      const printFocus = keepScroll && nextPage === "wholesale"
        ? main.querySelector(".w-print-menu[open] :focus") : null;
      put(main, view);
      if (nextPage === "schedule" && S.scheduleRoute) {
        plannerState = peopleUI.mountPlanner(S.scheduleRoute, route => {
          if (!current() || S.page !== "schedule" || location.hash !== routeHash() || !schedulePath(route)) return;
          S.scheduleRoute = route;
          const hash = routeHash();
          history.replaceState({...history.state, adminRoute:hash}, "", hash);
        });
      }
      if (nextPage === "payment-hub") paymentHubSyncDispose = paymentHub.mountPaymentHubReceiptSync(main);
      if (activeSearch) {
        const search = main.querySelector("#" + searchId);
        if (search) {
          const filters = search.closest(".ph-work-filters");
          if (filters) filters.open = true;
          search.value = activeSearch.value;
          search.focus({preventScroll:true});
          search.setSelectionRange(...selection);
        }
      }
      for (const id of openDetails) {
        const details = main.querySelector(`details[data-preserve-open="${CSS.escape(id)}"]`);
        if (!details) continue;
        details.dataset.scDisclosureRestored = "";
        details.addEventListener("toggle", function restoredToggle() {
          if (details.open) return;
          delete details.dataset.scDisclosureRestored;
          details.removeEventListener("toggle", restoredToggle);
        });
        details.open = true;
      }
      if (printFocus) {
        const menu = main.querySelector(".w-print-menu[open]");
        const action = printFocus.dataset.act;
        const target = action && menu?.querySelector(`[data-act="${CSS.escape(action)}"]:enabled`);
        (target || menu?.querySelector("summary"))?.focus({ preventScroll: true });
      }
      if (peoplePanes && splitPeople.matches) {
        for (const pane of main.querySelectorAll("[data-people-pane]")) {
          pane.scrollTop = peoplePanes.get(pane.dataset.peoplePane) || 0;
        }
      }
      if (crm || nextPage === "settings" && settingsTopic === "crm") {
        if (!window.AdminCrm?.mount) unavailable("crm");
        crmDispose = window.AdminCrm.mount($("#crmWorkspace"), {
          route: crm || {section:"settings"}, settingsOnly: !crm,
          icon: name => SC.svgi(P[name]),
          async openCustomerTool(tool, context) {
            const version = sheetVersion;
            const valid = () => current() && !context.signal.aborted && version === sheetVersion;
            if (await loadSection("wholesale", valid)) await window.SCAdminAssets.load("wh-customers");
            if (!valid() || !wholesale) throw new Error("The customer view changed. Reopen the tool to try again.");
            return wholesale.openCustomerTool(tool, context);
          },
          setSidebar(navigation) {
            if (!current() || !crm) return;
            customerSidebar = navigation;
            $("#crmSidebarHost")?.replaceChildren(navigation);
          },
          replaceRoute(section, filters) {
            if (!current()) return;
            if (section === "settings" && S.page !== "settings") {
              void show("settings", {settingsSection:"crm", fromHistory:true});
            } else if (S.page === "crm") {
              const hash = routeHash(undefined, {section, ...filters});
              history.replaceState({...history.state, adminRoute:hash}, "", hash);
            }
          },
          request: (path, { method, body, signal }) => {
            if (!current()) throw new Error("This page changed before the request started.");
            return api(method, path, body, signal);
          },
        });
      }
      if (nextPage === "parts") {
        const { ready, dispose } = (window.AdminParts || unavailable("parts")).mount($("#sharedParts"));
        crmDispose = dispose;
        await ready;
      }
      if (nextPage === "settings") {
        settingsUI.mounted(focusContent, settingsFocus);
        if (settingsSite && !keepScroll) {
          const sitePanel = main.querySelector(`[data-preserve-open="site-${CSS.escape(settingsSite)}"]`);
          if (sitePanel) { sitePanel.open = true; sitePanel.querySelector("summary")?.focus(); }
        }
        if (settingsTopic === "carrier-checks") wholesale?.mountSettingsChecks();
      }
      if (nextTool && consumer) {
        const mounted = await consumer.mountTool(nextTool, seoProduct);
        if (my !== seq) { mounted?.destroy(); return; }
        toolSession = mounted;
        document.title = (nextTool === "editor" ? "Site editor" : "Products") + " · Strangers Coffee Admin";
      }
      if (!keepScroll) SC.reveal(main);
      if (S.page === "wholesale") wholesale?.syncNavigation(desktopNav.matches, true, false, wholesaleRoute?.dispatchFocus);
      if (nextPage === "payment-hub" && current() && $("#paymentHubAccount")) {
        await mountPaymentHubAccount($("#paymentHubAccount"), paymentHubRoute, current, read);
      }
      if (nextPage === "payment-hub" && current() && $("#paymentHubPayroll")) {
        await mountPaymentHubPayroll($("#paymentHubPayroll"), paymentHubRoute, current, read);
      }
      if (!current()) return false;
      if (scroll != null) window.scrollTo(0, scroll);
      if (focusContent && document.activeElement === document.body) main.focus({ preventScroll: true });
      saveRoute();
      if (scheduleRoute === "training") await peopleUI.action("ps-training");
      if (nextPage === "wholesale" && wholesaleRoute?.order && !wholesaleRoute.workspace) {
        wholesale.openSelectedOrder(wholesaleRoute.order);
      } else if (nextPage === "wholesale" && wholesaleRoute?.section === "orders" && wholesaleRoute.view === "new") {
        await wholesale.openNewOrder(owner.id);
      }
      if (nextPage === "roasting" && !keepScroll && current()) roasting?.openSearchResult?.();
      if (nextPage === "payment-hub" && !keepScroll) {
        main.setAttribute("aria-busy", "false");
        await paymentHub.afterPaymentHubRoute(paymentHubRoute);
      }
      if (options.quickbooksReview && nextPage === "settings" && settingsTopic === "quickbooks") {
        // The QuickBooks factory reads the callback environment before the query is cleared.
        const clean = new URL(location.href);
        for (const key of ["quickbooks", "qbEnvironment", "quickbooksError"]) clean.searchParams.delete(key);
        history.replaceState(history.state, "", clean);
        await wholesale.act("wh-invoice-quickbooks");
      }
      if (!initial && current()) finishTiming?.();
    } catch (e) {
      if (my !== seq) return false;
      const roastError = nextPage === "roasting" && keepScroll && $("#rhRefreshError");
      if (roastError) {
        roastError.textContent = "Refresh failed. The previous roasting plan is still shown. " + e.message;
        roastError.hidden = false;
        return false;
      }
      if (nextPage === "reliability" && keepScroll && $("#rel-error")) {
        $("#rel-error").textContent = "Checks failed. The previous results are still shown.";
        return false;
      }
      if (nextPage === "system-health" && keepScroll && $("#systemHealthSnapshot")) {
        $("#systemHealthRefreshError").textContent = "Refresh failed. The previous snapshot is still shown.";
        return false;
      }
      if (nextPage === "overview" && keepScroll && $("#ov-refresh-error")) {
        $("#ov-refresh-error").textContent = "Refresh failed. The previous overview is still shown.";
        return false;
      }
      retryPage = () => show(page, { ...options, fromHistory: true });
      put(main, html`${head("Couldn't load this page", "")}<div class="group glass"><div class="item has-action"><span class="ic warn">${svg("warn")}</span><span class="tx"><span>${e.message}</span></span><span class="end"><button class="btn soft" type="button" data-act="${e.reloadAdmin ? "reload-admin" : "retry-page"}">${e.reloadAdmin ? "Reload Admin" : "Try again"}</button></span></div></div>`);
      if (focusContent && document.activeElement === document.body) main.focus({ preventScroll: true });
      return false;
    } finally {
      controller.abort();
      if (pageRequest === controller) pageRequest = undefined;
      if (current()) main.setAttribute("aria-busy", "false");
    }
    return true;
  }
  async function reload() {
    if (S.scheduleRoute) return; // The planner owns its refresh cycle and unsaved edits.
    if (S.page === "wholesale" && wholesale?.refreshCollection()) return;
    const page = S.page, previous = document.activeElement, main = $("#main");
    const details = previous?.matches("summary") && previous.parentElement.dataset.preserveOpen;
    const key = details && main.contains(previous) ? `details[data-preserve-open="${CSS.escape(details)}"]>summary` :
      previous && main.contains(previous) && previous !== main
      ? ["id", "data-act", "data-id", "data-go", "data-filter", "data-feed", "data-person"]
        .filter((attr) => previous.hasAttribute(attr))
        .map((attr) => `[${attr}="${CSS.escape(previous.getAttribute(attr))}"]`).join("")
      : "";
    const selection = previous?.matches('input[type="search"]') ?
      [previous.selectionStart, previous.selectionEnd, previous.selectionDirection] : null;
    const render = show(page, { keepScroll: true, consumerSection: consumerTool }), visit = seq;
    const shown = await render;
    if (visit !== seq) return false;
    if (key && S.page === page && !previous.isConnected && document.activeElement === document.body) {
      let target = main.querySelector(key);
      // Reload orders disappears once the conflict clears. Stay on this order
      // only if focus hasn't moved to another control while the request ran.
      if (!target && page === "wholesale" && previous.dataset.act === "wh-refresh-orders") {
        const row = main.querySelector(`[data-order-entry="${CSS.escape(previous.dataset.id)}"]`);
        target = row?.querySelector('[data-act="wh-next"]:enabled') || row?.querySelector('[data-act="wh-order"]:enabled');
      }
      (target?.getClientRects().length ? target : main).focus({ preventScroll: true });
      if (selection && target?.matches('input[type="search"]')) target.setSelectionRange(...selection);
    }
    return shown;
  }

  /* ---------- views ---------- */
  const VIEWS = {};
  const install = (factory, options) => {
    try { return factory?.(options); }
    catch (error) { window.SCReportError?.(error.message, error.stack || "", { quiet: true }); }
  };
  const unavailable = (page) => {
    throw Object.assign(new Error(PAGE_LABELS.get(page) + " couldn’t start. Reload Admin to try again."), { reloadAdmin: true });
  };
  let wholesale, trade, paymentHub, pendingAccounts, sickness, consumer, overviewUI, settingsUI, roasting, peopleUI;
  let cache = {};
  const initializedSections = new Set();
  function leaveRoasting() {
    roasting = undefined;
    initializedSections.delete("roasting");
  }
  const sectionGroups = {
    parts: "parts",
    roasting: "roasting", reliability: "reliability", overview: "overview", wholesale: "wholesale", "payment-hub": "payment-hub", consumer: "consumer", sickness: "sickness", crm: "crm", settings: "settings",
    schedule: "schedule", people: "team", sites: "team", activity: "team", security: "team", data: "team",
  };
  const pageReadPaths = {
    roasting: "/api/admin/roasting", overview: "/api/admin/overview", people: "/api/admin/people", sites: "/api/admin/sites",
    security: "/api/admin/security", data: "/api/admin/backups",
  };
  // Online orders and wholesale fulfilment load independently, but share these routes.
  function orderTabs(active) {
    const dest = [["Fulfilment", "wholesale/orders/all"], ["Online", "consumer/orders"],
      ["Tracking", "wholesale/royal-mail/tracking"], ["History", "wholesale/orders/history"]];
    return html`<nav class="w-hub-tabs" aria-label="Order views">${dest.map(([label, path]) =>
      html`<a href="#${path}" aria-current="${label === active ? "page" : "false"}">${label}</a>`)}</nav>`;
  }
  const wholesaleRoot = "/api/admin/wholesale";
  const wholesaleNavigation = wholesaleRoot + "/navigation";
  const initialWholesaleReads = {
    "bike-courier": [wholesaleNavigation, wholesaleRoot + "/bike-courier", wholesaleRoot + "/bike-courier/notifications"],
    tabs: [wholesaleNavigation, wholesaleRoot + "/tabs"],
    insights: [wholesaleNavigation, wholesaleRoot + "/insights"],
  };
  const orderListPath = params => wholesaleRoot + "/orders?" + params;
  const wholesaleSections = new Map([["bike-courier", "wh-bike"], ["customers", "wh-customers"], ["invoices", "wh-invoices"], ["insights", "wh-insights"], ["tabs", "wh-tabs"]]);
  const shippingViews = new Map([["queue", "wh-queue"], ["collection", "wh-collection"], ["attention", "wh-attention"], ["checks", "wh-checks"], ["labels", "wh-labels"], ["tracking", "wh-tracking"]]);
  const wholesaleFeature = (section, view) => section === "royal-mail" ? shippingViews.get(view || "queue") : wholesaleSections.get(section);
  function payrollRoute(page) {
    return page === "payment-hub" && paymentHubRoute?.view === "reconciliation" &&
      new URLSearchParams(paymentHubRoute.query).get("tool") === "payroll";
  }
  const peopleSection = page => ["schedule","people","sickness"].includes(page) || payrollRoute(page);
  async function loadSection(page, current) {
    const group = sectionGroups[page];
    if (group) await Promise.all([window.SCAdminAssets.load(group), payrollRoute(page) && window.SCAdminAssets.load("schedule")]);
    if (!current()) return false;
    if (peopleSection(page) && !peopleUI) {
      peopleUI = install(window.AdminPeople, {
        html, svg, api, put, openSheet, closeSheet, reload, toast, links: () => S.links, show,
        active: () => S.me?.role === "admin" && peopleSection(S.page)
      });
      if (!peopleUI) unavailable(page);
    }
    if (initializedSections.has(page)) {
      if (page === "payment-hub" && !paymentHub) unavailable(page);
      return true;
    }
    if (page === "payment-hub" || page === "wholesale") {
      trade ??= install(window.AdminTradeTools, {
        install, api, html, raw, svg, put, openSheet, closeSheet, reload, toast, closePaymentHubReceipt,
        isActive: () => Boolean(S.me) && (S.page === "wholesale" || S.page === "payment-hub" || S.page === "settings" && wholesaleSettingTopics.has(settingsTopic)),
      });
      if (!trade) unavailable(page);
    }
    initializedSections.add(page);
    if (page === "settings") {
      settingsUI = install(window.AdminSettings, {html, svg, getAccount:() => S.me, getLinks:() => S.links, getLocked:() => S.locked, summaryText, nativeDetail:settingsDetail, groups:settingsDirectory});
      if (!settingsUI) unavailable("settings");
    } else if (page === "payment-hub") {
      paymentHub = install(window.AdminPaymentHub, {
        trade, navigationPath: wholesaleNavigation, isActive: () => Boolean(S.me) && S.page === "payment-hub",
        onPendingAccounts: count => {
          if (!S.me || S.page !== "payment-hub") return;
          if (wholesale) wholesale.pendingAccounts(count);
          else pendingAccounts = count;
        },
      });
      if (!paymentHub) unavailable(page);
    } else if (page === "wholesale") {
      Object.assign(P, window.SCWholesalePreparation?.iconPaths);
      wholesale = install(window.WholesaleAdmin, {
        install, api, html, raw, svg, put, head, orderTabs, openSheet, closeSheet, reload, toast,
        getSheetVersion: () => sheetVersion, getAccount: () => S.me, featureForRoute: wholesaleFeature, wideOrders: wideWholesaleOrders, orderListPath, navigationPath: wholesaleNavigation,
        isActive: () => Boolean(S.me) && (S.page === "wholesale" || S.page === "payment-hub" || S.page === "settings" && wholesaleSettingTopics.has(settingsTopic)),
        onNavigationChange: () => { if (S.me) renderNav(); },
        onSectionChange: id => act("wh-tab", id),
        onShippingViewChange: id => act("wh-royal-mail-view", id),
        onPaymentHub: (target, dispatchFocus) => goPaymentHub(parseRoute(target).paymentHubRoute, dispatchFocus),
        trade,
      });
      if (wholesale && pendingAccounts !== undefined) {
        wholesale.pendingAccounts(pendingAccounts);
        pendingAccounts = undefined;
      } else renderNav();
    } else if (page === "roasting") {
      const visit = install(window.AdminRoasting, {
        html, raw, svg, api, put, openSheet, closeSheet, reload, toast,
        active: () => S.me?.role === "admin" && S.page === "roasting" && roasting === visit,
      });
      roasting = visit;
    } else if (page === "sickness") {
      sickness = install(window.AdminSickness, { api, html, raw, svg, put, head, openSheet, closeSheet, reload, toast, links: () => S.links || {} });
    } else if (page === "consumer") {
      consumer = install(window.AdminConsumer, { api, html, raw, svg, put, head, orderTabs, openSheet, closeSheet, toast, confirmSheet,
        onPanelChange(id) {
          const target = routeHash(undefined, undefined, id, null);
          if (S.page !== "consumer" || target === location.hash) return;
          saveRoute();
          history.pushState({adminEntry: ++routeEntry, adminRoute:target}, "", target);
          renderNav();
        },
        openSection(id, seoProduct) {
          if (id === "collection") return goSettings("collection");
          saveRoute();
          return show("consumer", { consumerSection: id, focusContent: true, seoProduct });
        },
      });
    } else if (page === "overview") {
      overviewUI = install(window.AdminOverview, {
        html, raw, svg, openSheet, closeSheet, put, getData: () => cache.overview, links: () => S.links,
        getUser: () => S.me, getPreferences: dashboardPreferences,
        shortcuts: overviewShortcuts,
        saveShortcuts: ids => { localStorage.setItem(shortcutKey(), JSON.stringify(ids)); renderNav(); }
      });
    }
    return true;
  }
  const wholesaleSettingTopics = new Set(["display","royal-mail","carrier-checks","bike-courier","invoices","quickbooks","announcement","order-alerts","roasting"]);
  const consumerSettingTopics = new Set(["checkout","collection","appearance"]);
  function settingAssets(topic) {
    if (formerPages.has(topic)) return ["team"];
    if (topic === "crm") return ["crm"];
    if (consumerSettingTopics.has(topic)) return ["consumer"];
    if (!wholesaleSettingTopics.has(topic)) return [];
    const feature = { "carrier-checks":"wh-checks", "bike-courier":"wh-bike", invoices:"wh-invoices", quickbooks:"wh-invoices", roasting:"wh-insights" }[topic];
    return feature ? ["wholesale", feature] : ["wholesale"];
  }
  function goPaymentHub(route, dispatchFocus) {
    if (!route) return;
    if (location.hash === hubHash(route) && S.page === "payment-hub") {
      if ($("#sheet .admin-reports")) closeSheet();
      return;
    }
    saveRoute();
    if (dispatchFocus && history.state?.adminEntry) {
      history.replaceState({...history.state, dispatchFocus:{...dispatchFocus, scroll:window.scrollY}}, "");
    }
    closeSheet();
    return show("payment-hub", {paymentHubRoute: route, focusContent:true});
  }
  function closePaymentHubReceipt() {
    if (S.page !== "payment-hub" || paymentHubRoute?.view !== "payments" || hubHash(paymentHubRoute) !== location.hash) return;
    const params = new URLSearchParams(paymentHubRoute.query), id = params.get("payment");
    const receiptTool = ["receipt-sync", "receipt-totals", "receipt-controls", "receipt-approval"].includes(params.get("tool"));
    if (!id && !receiptTool) return;
    for (const key of ["payment", "exportId", "remoteId"]) params.delete(key);
    if (receiptTool) params.delete("tool");
    paymentHubRoute = hubRoute("payments", params);
    const hash = hubHash(paymentHubRoute);
    history.replaceState({ ...history.state, adminRoute: hash }, "", hash);
    saveRoute();
    return id;
  }
  const goSettings = (topic, edit, {settingsSearch, site} = {}) => {
    const hubReturn = topic === "quickbooks" && S.page === "payment-hub" ? location.hash : undefined;
    saveRoute();
    return show("settings", {settingsSection:topic, settingsSearch, site, focusContent:true}).then(async shown => {
      if (shown && hubReturn && S.page === "settings" && settingsTopic === topic) {
        history.replaceState({...history.state, quickBooksHubReturn:hubReturn, quickBooksHubBack:true}, "");
      }
      if (shown && edit && S.page === "settings" && settingsTopic === topic) {
        const control = document.querySelector(`.as-content [data-act="${CSS.escape(edit)}"]:enabled`);
        if (control) {
          control.focus({preventScroll:true});
          await wholesale?.act(edit, control.dataset.id, control);
        }
      }
      return shown;
    });
  };
  async function settingsDetail(topic, read, ui) {
    const visit = seq, owner = S.me;
    const current = () => S.me === owner && seq === visit && S.page === "settings" && settingsTopic === topic;
    if (topic === "crm") {
      await window.SCAdminAssets.load("crm");
      return html`<div id="crmWorkspace"></div>`;
    }
    if (formerPages.has(topic)) {
      await window.SCAdminAssets.load("team");
      return current() ? VIEWS[topic](read) : html``;
    }
    if (consumerSettingTopics.has(topic)) {
      if (!await loadSection("consumer", current)) return html``;
      return consumer.settingsView(topic, read);
    }
    if (wholesaleSettingTopics.has(topic)) {
      if (!await loadSection("wholesale", current)) return html``;
      const content = await wholesale.settingsView(topic, read, ui);
      if (topic !== "display") return content;
      const choose = (name, title) => html`<button class="btn sm soft" type="button" data-act="admin-${name}" aria-haspopup="dialog">${title}</button>`;
      return html`${ui.card("Admin dashboard", [
        ui.row("Appearance", "Light, dark or your device setting.", choose("theme","Theme")),
        ui.row("Today", "Choose the cards and priorities you see first.", choose("personalise","Personalise")),
        ui.row("My shortcuts", "Pin up to four pages on this device.", choose("shortcuts","Edit shortcuts"))
      ])}${content}`;
    }
    return html``;
  }
  VIEWS.settings = read => settingsUI.view(settingsTopic, read);
  VIEWS.crm = () => html`<div id="crmWorkspace"></div>`;
  VIEWS.wholesale = read => wholesale ? wholesale.view(read) : unavailable("wholesale");
  async function mountPaymentHubAccount(host, route, current, read) {
    const params = new URLSearchParams(route.query);
    const id = params.get("customer") || "";
    const branch = params.get("branch") || "all";
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id) || !/^[A-Za-z0-9_-]{1,80}$/.test(branch)) {
      put(host, html`<p role="status">Choose a billing account and location.</p>`);
      return;
    }
    const customerId = "wholesale:" + id;
    const endpoint = "/api/admin/crm/customers/" + encodeURIComponent(customerId);
    const controller = new AbortController();
    const signal = controller.signal;
    crmDispose = () => controller.abort();
    put(host, html`<p role="status">Loading billing account…</p>`);
    try {
      const [data, profile] = await Promise.all([
        read(endpoint + "/account"), read(endpoint), window.SCAdminAssets.load("crm-account"), window.SCAdminAssets.load("crm"),
      ]);
      if (!current() || signal.aborted) return;
      if (branch !== "all" && !data.wholesale?.locations.some(location => location.id === branch)) {
        put(host, html`<p role="status">This location is unavailable for the billing account.</p>`);
        return;
      }
      const returnHash = history.state?.customerReturn;
      const customerBack = typeof returnHash === "string" &&
        returnHash.split("?")[0] === "#crm/customers/" + encodeURIComponent(customerId) ? returnHash : "";
      window.AdminCrmAccount.mount(host, {
        data, customer: profile.customer, signal, accountRequest: (path = "", options = {}) => {
          if (!current() || signal.aborted) throw new Error("This billing account changed before the request started.");
          return api(options.method || "GET", endpoint + "/account" + path, options.body, options.signal || signal);
        },
        route: {tab:"billing", branch, statement:params.get("statement") === "1", paired:params.get("paired")},
        financeOnly: true,
        back: {href:customerBack || "#crm/customers/" + encodeURIComponent(customerId) + "?" + new URLSearchParams({tab:"billing",branch}), label:"Customer billing"},
        onBranch: location => goPaymentHub(hubRoute("invoices", {tool:"account", customer:id, branch:location})),
      });
    } catch (error) {
      if (current() && !signal.aborted) put(host, html`<p role="alert">${error.message}</p><div class="row">
        <a class="btn soft" href="#payment-hub/invoices?customer=${id}&branch=${branch}">Open invoice register</a>
        ${branch === "all" && [403,404].includes(error.status) ? html`
          <a class="btn soft" href="#payment-hub/invoices?tool=legacy-account&customer=${id}">Open account statement and schedule</a>
          <a class="btn soft" href="#payment-hub/invoices?tool=policy&customer=${id}">Edit billing policy</a>` : ""}
      </div>`);
    }
  }
  async function mountPaymentHubPayroll(host, route, current, read) {
    const params = new URLSearchParams(route.query);
    const period = params.get("period") || "";
    const monthly = params.get("mode") !== "week";
    const left = host.querySelector("[data-ph-payroll-people]"), right = host.querySelector("[data-ph-payroll-detail]");
    const valid = monthly ? /^\d{4}-(0[1-9]|1[0-2])$/.test(period)
      : /^\d{4}-\d{2}-\d{2}$/.test(period) && Number.isFinite(Date.parse(period)) && monday(period) === period;
    if (!period || !valid) {
      put(right, html`<div class="iw-panel-body"><p role="status">${period ? "Choose a valid payroll period." : "Choose a week or month to review payroll."}</p></div>`);
      return;
    }
    put(right, html`<div class="iw-panel-body"><p role="status">Loading payroll review…</p></div>`);
    const query = "/api/rota/hours?" + new URLSearchParams({[monthly ? "month" : "payWeek"]:period});
    const active = () => current() && host.isConnected;
    try {
      const [result] = await Promise.all([read(query), window.SCAdminAssets.load("hub-payroll")]);
      if (!active()) return;
      const periodLabel = new Intl.DateTimeFormat("en-GB", monthly ? { month: "long", year: "numeric", timeZone: "UTC" }
        : { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date((monthly ? period + "-01" : period) + "T12:00:00Z"));
      const refresh = async () => {
        if (!active() || !await reload()) return;
        const updated = $("#paymentHubPayroll");
        if (host.classList.contains("ph-payroll-open")) updated?.classList.add("ph-payroll-open");
        updated?.querySelector("[data-payroll-focus]")?.focus({preventScroll:true});
      };
      let selected = "", opener;
      const hours = value => `${new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 }).format(value)} h`;
      const figures = person => [person.missingRecords ? `${person.missingRecords} without recorded hours` : "", person.holidayHours ? `${hours(person.holidayHours)} paid leave` : "",
        person.holidayDays ? `${person.holidayDays} days paid leave` : ""].filter(Boolean).join(" · ");
      const payrollRows = () => put(left, html`${result.people.length ? html`<div class="iw-list ph-payroll-people-list">${result.people.map(person => html`
        <button type="button" class="item ph-row" data-ph-payroll-person="${person.userId}" ${selected === person.userId ? raw('aria-current="true" data-selected="true"') : ""}>
          <span class="ic acc" aria-hidden="true">${svg("user")}</span><span class="tx"><b>${person.name}</b>${figures(person) ? html`<span>${figures(person)}</span>` : ""}</span>
          <span class="ph-row-end"><strong>${hours(person.hours)}</strong><span class="pill ${person.missingRecords ? "warn" : "ok"}">${person.missingRecords ? "Check shift" : "Recorded"}</span></span>
        </button>`)}</div>` : html`<p class="hint ph-payroll-empty">No shifts or time off in this period.</p>`}`);
      const evidence = SCPayroll.review(result, monthly);
      const signoff = SCPayroll.signoffActions(result, {query, isCurrent:active, api, toast, refresh});
      const leave = [result.holidayHours && hours(result.holidayHours), result.holidayDays && `${result.holidayDays} ${result.holidayDays === 1 ? "day" : "days"}`].filter(Boolean).join(" · ") || "0 h";
      const totalHours = result.holidayDays ? "Includes day-based leave" : hours(result.total + result.holidayHours);
      function showPayroll(person, focus = false) {
        selected = person?.userId || "";
        payrollRows();
        const missing = result.missing.filter(shift => person && shift.userId === person.userId);
        const rota = new URL(host.dataset.rotaHours);
        if (missing[0]) rota.hash = "schedule/week/" + monday(missing[0].day);
        const body = person ? html`<div class="ph-work-identity ph-payroll-private-value"><h4>${person.name}</h4><p class="hint">${periodLabel}</p><strong class="ph-work-amount">${hours(person.hours)}</strong></div>
          ${person.missingRecords ? html`<div class="iw-recovery-status"><span class="ic warn" aria-hidden="true">${svg("warn")}</span><div><h4>Shift hours need a check</h4><p class="hint">${person.missingRecords === 1 ? "One shift has" : `${person.missingRecords} shifts have`} no recorded hours.</p></div></div>` : ""}
          <dl class="iw-pairs ph-payroll-private-value">${[["Planned work", hours(person.plannedHours)], ["Recorded work", hours(person.recordedHours)], ["Paid leave", hours(person.holidayHours)], ["Overtime", hours(person.overtime)]].map(([name, value]) => html`<div><dt>${name}</dt><dd>${value}</dd></div>`)}</dl>
          ${missing.length ? html`<ul class="payroll-list">${missing.map(shift => html`<li>${shift.day} · ${shift.start}–${shift.end}</li>`)}</ul>` : ""}
          ${person.missingRecords ? html`<a class="btn sm" href="${rota.href}">Review shift in Rota</a>` : ""}`
          : html`<div class="ph-work-identity"><h4>${periodLabel}</h4><p class="hint ph-payroll-private-value">${result.people.length} ${result.people.length === 1 ? "team member" : "team members"} · All locations</p>
            <strong class="ph-work-amount ph-payroll-private-value">${hours(result.total)} for payroll</strong></div>
            <dl class="ph-balances ph-payroll-private-value">${[["Work for payroll", hours(result.total)], ["Paid leave", leave], ["Total payable", totalHours]].map(([name, value]) => html`<div><dt>${name}</dt><dd>${value}</dd></div>`)}</dl>`;
        put(right, html`<header><button class="btn soft sm ph-payroll-back" type="button" data-ph-payroll-back>${svg("chev")} Back</button>
          <h3 id="phPayrollTitle" tabindex="-1">${person ? "Shift review" : "Payroll totals"}</h3></header>
          <div class="iw-panel-body">${body}<div data-ph-payroll-review></div></div>`);
        const review = right.querySelector("[data-ph-payroll-review]");
        if (person) {
          const other = [...evidence].find(node => node.classList.contains("tablepanel"));
          const row = [...(other?.querySelectorAll("tbody tr") || [])][result.people.findIndex(value => value.userId === selected)];
          const away = row?.querySelector(".away");
          if (away && away.textContent !== "–") review.append(SC.el("div", { class: "ph-payroll-private-value" },
            ...Array.from(away.childNodes, child => child.cloneNode(true))));
        } else review.append(signoff, ...evidence);
        if (focus) {
          host.classList.add("ph-payroll-open");
          right.querySelector("#phPayrollTitle")?.focus({ preventScroll: true });
          right.scrollIntoView({ block: "nearest", behavior: "instant" });
        }
      }
      host.addEventListener("click", event => {
        const control = event.target.closest("[data-ph-payroll-person], [data-ph-payroll-show], [data-ph-payroll-back]");
        if (!control || !active()) return;
        if (control.hasAttribute("data-ph-payroll-back")) {
          host.classList.remove("ph-payroll-open");
          const person = opener?.dataset.phPayrollPerson;
          showPayroll();
          (person ? Array.from(left.querySelectorAll("[data-ph-payroll-person]")).find(button => button.dataset.phPayrollPerson === person) : opener)?.focus({ preventScroll: true });
          return;
        }
        opener = control;
        showPayroll(result.people.find(person => person.userId === control.dataset.phPayrollPerson), true);
      });
      showPayroll();
    } catch (error) {
      if (active()) put(right, html`<div class="iw-panel-body"><p role="alert">${error.message}</p><button class="btn soft" type="button" data-act="reload-payroll">Try again</button></div>`);
    }
  }
  VIEWS.schedule = read => peopleUI ? peopleUI.view(read, S.scheduleRoute) : unavailable("schedule");
  VIEWS.roasting = read => roasting ? roasting.view(read) : unavailable("roasting");
  VIEWS.sickness = async () => sickness ? html`${peopleUI.tabs("sickness")}${await sickness.view()}` : unavailable("sickness");
  VIEWS.consumer = () => consumer ? consumer.view() : unavailable("consumer");
  VIEWS.overview = async read => {
    if (!overviewUI) unavailable("overview");
    const owner = S.me;
    const d = await read(pageReadPaths.overview);
    if (S.me !== owner) return;
    cache.overview = d; S.locked = d.stats.people.locked; renderNav(); refreshSick(); refreshExtra(); refreshAttention(d);
    return overviewUI.view(d);
  };

  const workspacePanelHead = (title, description = "", count = "") => html`<header class="team-panel-head"><div><h2>${title}</h2>${description ? html`<p>${description}</p>` : ""}</div>${count ? html`<span class="team-panel-count">${count}</span>` : ""}</header>`;

  VIEWS.people = async read => {
    // Searching, filtering and opening a row reuse what's loaded; anything else (a save, a page visit) loads afresh.
    const d = S.local && cache.peopleData ? cache.peopleData : await read(pageReadPaths.people);
    S.local = false;
    cache.peopleData = d;
    cache.people = d.people;
    if (S.peopleRouteId && d.people.some(person => person.id === S.peopleRouteId && !person.active)) S.filter = "off";
    const hasInactive = d.people.some(person => !person.active);
    if (!hasInactive && S.filter === "off") S.filter = "all";
    const q = S.q.trim().toLowerCase();
    const inFilter = p => {
      if (S.filter === "off") return !p.active;
      if (!p.active) return false;
      if (S.filter === "locked") return p.locked;
      if (S.filter === "new") return !p.lastLoginAt;
      return S.filter === "all" || p.role === S.filter;
    };
    const list = d.people.filter((p) => inFilter(p) &&
      (!q || p.name.toLowerCase().includes(q) || p.username.toLowerCase().includes(q) || (p.email || "").toLowerCase().includes(q)));
    const filters = [["all", "Everyone"], ["staff", "Staff"], ["manager", "Managers"], ["admin", "Admins"], ["locked", "Locked"], ["new", "Never signed in"], ...(hasInactive ? [["off", "Switched off"]] : [])];
    const selected = list.find(person => person.id === S.open);
    const missingRecord = S.peopleRouteId && !d.people.some(person => person.id === S.peopleRouteId);
    return html`
      ${head("People", "Manage staff accounts, rota details and training.", html`<button class="btn" type="button" data-act="add">${svg("plus")}Add person</button>`)}
      ${peopleUI.tabs("people")}
      <div class="toolbar glass people-tools team-toolbar">
        <label class="search">${svg("search")}<input id="q" type="search" placeholder="Name, username or email" aria-label="Search people" value="${S.q}"></label>
        <div class="seg admin-filters" role="group" aria-label="Show" data-sc-slider="admin-people-filter">${filters.map(([k, t]) => html`<button type="button" aria-pressed="${S.filter === k}" data-filter="${k}">${t}</button>`)}</div>
      </div>
      ${missingRecord ? html`<p class="callout" role="status">This staff profile is no longer available.</p>` : ""}
      <div class="people-workspace ${selected ? "has-profile" : ""}">
        <section class="group glass people-directory" data-people-pane="directory:${S.filter}:${q}" aria-label="Team directory">${workspacePanelHead("Team directory", "", plural(list.length, "person", "people"))}${list.length ? list.map(personRow) : html`<div class="empty people-empty">${svg("search")}<span>${q ? "No people match your search." : "No people match this filter."}</span>${q ? html`<button class="btn soft" type="button" data-act="people-clear-search">Clear search</button>` : ""}</div>`}</section>
        ${selected ? personDetail(selected, d.topics) : html`<aside class="glass team-panel people-start"><div class="empty">${svg("people")}<div><strong>Staff profile</strong><p>Select someone to see their account, rota and training.</p></div></div></aside>`}
      </div>`;
  };
  function personRow(p) {
    const flag = !p.active ? html`<span class="pill">Switched off</span>` : p.locked ? html`<span class="pill bad">Locked</span>`
      : !p.lastLoginAt ? html`<span class="pill warn">Not signed in yet</span>` : p.rota.weekOvertime ? html`<span class="pill warn">${hrs(p.rota.weekOvertime)} overtime</span>` : "";
    const where = worksAt(p.rota);
    const open = S.open === p.id;
    return html`
      <button class="item ${p.active ? "" : "off"}" type="button" data-person="${p.id}" aria-expanded="${open}">
        <span class="av" aria-hidden="true">${ini(p.name)}</span>
        <span class="tx"><b>${p.name}${p.id === S.me.id ? " (you)" : ""}</b><span>${where} · ${p.lastLoginAt ? `signed in ${when(p.lastLoginAt)}` : "never signed in"}</span></span>
        <span class="end">${flag}<span class="${flag ? "opt" : ""}">${rolePill(p.role)}</span><span class="chev">${svg("chev")}</span></span>
      </button>`;
  }
  function personDetail(p, topics) {
    const r = p.rota, max = r.contractMax;
    const pat = r.pattern || {};
    const over = r.weekOvertime;
    const offs = r.timeOff.length ? r.timeOff.map((t) => `${isoShort(t.from)}${t.to !== t.from ? `–${isoShort(t.to)}` : ""}${t.status === "requested" ? " (asked)" : ""}`).join(", ") : "None booked";
    const done = p.training.topics.length;
    // A profile combines training from every kitchen. Link to the kitchens
    // holding the records, even when they differ from the primary rota site.
    const trainingSites = SITES.filter(([,name]) => p.training.sites?.includes(name));
    if (!trainingSites.length) {
      const primary = SITES.find(([id]) => id === r.primarySite);
      if (primary) trainingSites.push(primary);
    }
    const self = p.id === S.me.id;
    return html`
      <div class="person-workspace" data-people-pane="profile:${p.id}" role="region" aria-labelledby="personName"><button class="btn soft person-back" type="button" data-act="person-back">${svg("chev")}Back to people</button><section class="detail glass person-summary"><header class="person-workspace-head"><span class="av" aria-hidden="true">${ini(p.name)}</span><div class="person-identity"><h2 id="personName">${p.name}</h2><p>${worksAt(r)}</p></div><div class="person-badges">${rolePill(p.role)}${p.active ? p.locked ? html`<span class="pill bad">Locked</span>` : html`<span class="pill ok">Active</span>` : html`<span class="pill">Switched off</span>`}</div></header>
        <div class="dbar" role="group" aria-label="Account actions for ${p.name}">
          <button class="btn sm soft" type="button" data-act="edit" data-id="${p.id}">${svg("pen")}Edit account</button>
          <button class="btn sm soft" type="button" data-act="order-access" data-id="${p.id}">${svg("coffee")}Wholesale orders access</button>
          <details class="person-account-actions" data-preserve-open="person-${p.id}"><summary class="btn sm soft">${svg("shield")}Account actions${svg("chev")}</summary><div class="row">
          ${p.active ? html`<button class="btn sm soft" type="button" data-act="password" data-id="${p.id}">${svg("key")}Temporary password</button>` : ""}
          ${p.locked ? html`<button class="btn sm soft" type="button" data-act="unlock" data-id="${p.id}">${svg("lock")}Unlock</button>` : ""}
          ${p.active ? html`<button class="btn sm soft" type="button" data-act="signout" data-id="${p.id}">${svg("out")}Sign out everywhere</button>` : ""}
          ${self ? "" : p.active ? html`<button class="btn sm bad" type="button" data-act="off" data-id="${p.id}">Switch off</button>` : html`<button class="btn sm" type="button" data-act="on" data-id="${p.id}">Switch back on</button>`}
          </div></details>
        </div></section>
        <div class="cards">
          <section class="card glass" aria-label="Account">
            <div class="chead"><h3><span class="ic acc">${svg("user")}</span>Account</h3></div>
            ${kv("Username", p.username)}${kv("Role", rolePill(p.role))}${kv("Last sign-in", p.lastLoginAt ? cap(when(p.lastLoginAt)) : "Never")}
            ${kv("Quick PIN", p.role === "admin" ? "Admins use their password" : p.quickPin ? "Set" : "Not set")}
            ${p.role !== "staff" ? html`<div class="kv"><span>Monday summary</span><span class="kvact">${summaryText(p)} <button class="btn sm soft" type="button" data-act="summary" data-id="${p.id}">Change</button></span></div>` : ""}
            ${kv("Added", `${dmy(p.createdAt)}${p.createdBy ? ` by ${p.createdBy}` : ""}`)}
          </section>
          <section class="card glass" aria-label="Staff profile">
            <div class="chead"><h3><span class="ic acc">${svg("user")}</span>Staff profile</h3><button class="btn sm soft" type="button" data-act="profile" data-id="${p.id}">${svg("pen")}Edit profile</button></div>
            ${kv("Start date", p.profile.startDate ? dmyIso(p.profile.startDate) : "Not set")}
            ${kv("Contact number", p.profile.phone || "Not given")}
            ${kv("Contact email", p.email || "None: no rota emails")}
            <div class="kv stack"><span>Home address</span><span class="addr">${p.profile.address || "Not given"}</span></div>
            <p class="hint">Visible to this person and admins. Staff can update their contact details in My profile. Only admins set the start date.</p>
          </section>
          <section class="card glass" aria-label="Rota">
            <div class="chead"><h3><span class="ic acc">${svg("clock")}</span>Rota</h3><a class="link" href="#schedule/week">Open</a></div>
            <div class="hero">
              <div class="big"><b>${hrs(r.weekHours)}</b><span>this week · contract ${contract(r)}</span>${over ? html`<span class="pill warn">${hrs(over)} overtime</span>` : ""}</div>
              ${max ? html`${meter((r.weekHours / max) * 100, over ? "over" : "")}<div class="scale"><span>0</span><span>${max}h max</span></div>` : ""}
            </div>
            ${kv("Primary site", r.primarySite ? siteName(r.primarySite) : "Not set")}
            ${kv(r.primarySite ? "Can also work at" : "Works at", r.sites.length ? html`<span class="chips">${r.sites.map((s) => html`<span class="chip">${siteName(s)}</span>`)}</span>` : r.primarySite ? "No other sites" : "Any site")}
            <div class="kv stack"><span>When they can work</span>
              <div class="week">${DAYS.map(([k, ab, full]) => { const v = pat[k]; const off = v === "off"; const t = v && typeof v === "object" ? `${v.from || ""}–${v.to || ""}` : "";
                return html`<span class="${off ? "off" : ""}" title="${full}: ${off ? "can't work" : t || "any time"}" aria-label="${full}: ${off ? "can't work" : t || "any time"}">${ab}${t ? html`<small>${t}</small>` : ""}</span>`; })}</div></div>
            ${kv("Time off", offs)}
            ${p.active ? html`<div class="foot"><button class="btn sm soft" type="button" data-act="avail" data-id="${p.id}">${svg("pen")}Edit sites and availability</button></div>` : ""}
          </section>
          <section class="card glass" aria-label="Kitchen Diary">
            <div class="chead"><h3><span class="ic ok">${svg("cal")}</span>Kitchen Diary</h3></div>
            <div class="hero">
              <div class="big"><b>${done} of ${topics.length}</b><span>training topics${done === topics.length ? " · all done" : ""}</span></div>
              ${meter(topics.length ? (done / topics.length) * 100 : 0, done < topics.length ? "part" : "")}<div class="scale"><span>0</span><span>${topics.length} topics</span></div>
            </div>
            <div class="kv stack"><span>Topics</span><span class="chips left">${topics.map((k) => p.training.topics.includes(k) ? html`<span class="chip done">${svg("ok")}${TOPIC_NAMES[k] || k}</span>` : html`<span class="chip off">${TOPIC_NAMES[k] || k}</span>`)}</span></div>
            ${kv("Signed their record", p.training.signedAt ? dmy(p.training.signedAt) : "Not yet")}
            <div class="foot">${trainingSites.length ? trainingSites.map(([id,name]) =>
              html`<a class="btn sm soft" href="${diaryLink("staff",id)}">${name} training</a>`)
              : html`<a class="btn sm soft" href="${diaryLink("staff")}">Open staff training</a>`}</div>
          </section>
        </div>
      </div>`;
  }

  VIEWS.sites = async read => {
    const d = await read(pageReadPaths.sites);
    cache.sites = d.sites;
    const diarySetup = id => diaryLink("setup", id);
    const hoursText = (r) => (r.opensAt && r.closesAt ? `${r.opensAt}–${r.closesAt}` : "Not set");
    // The diary's daily Slack reminders to the site's channel (src/slackDiary.ts).
    const slack = (s) => !s.slack ? "" : html`<div class="sub">${svg("pulse")}Slack reminders</div>
      ${kv("Channel", `#${s.slack.channel}`)}${kv("Sent at", s.slack.times)}
      ${s.slack.connected ? html`<div class="acts"><button class="btn sm soft" type="button" data-act="slacktest" data-id="${s.id}:morning">Send a test morning message</button><button class="btn sm soft" type="button" data-act="slacktest" data-id="${s.id}:evening">Send a test end-of-day message</button></div>`
        : html`<div class="callout">${svg("warn")}<span>Not connected yet. Add the channel's Slack webhook as the <b>${s.slack.secret}</b> secret in Cloudflare (README-deploy.md).</span></div>`}`;
    const other = (r) => { const e = Object.entries(r.dayHours || {}); return e.length ? e.map(([k, v]) => `${(DAYS.find((x) => x[0] === k) || [k, k, k])[2].slice(0, 3)} ${v.opensAt}–${v.closesAt}`).join(", ") : "Same every day"; };
    return html`
      ${head("Sites", "Review diary setup, opening hours and staffing by site.")}
      <section class="team-panel team-sites" aria-label="Site directory">
      ${workspacePanelHead("Site directory", `${d.sites.filter(site => site.setUp).length} of ${d.sites.length} set up`, plural(d.sites.length, "site"))}
      <div class="sites">
        ${d.sites.map((s) => !s.setUp ? html`
          <details class="site glass" data-preserve-open="site-${s.id}"><summary><span class="ic acc">${svg("house")}</span><div><h3>${s.name}</h3><p>${s.address}</p></div><span class="pill warn">Not set up</span>${svg("chev")}</summary><div class="site-content">
            <div class="callout">${svg("warn")}<span>The ${s.name} has no diary Setup yet, so it isn't counted in the diary and can't have shifts on the Rota.</span></div>
            ${kv("People who work here", s.people ? `${s.people}${s.anywhere ? `, plus ${s.anywhere} at any site` : ""}` : s.anywhere ? `${s.anywhere} at any site` : "None yet")}
            <div class="acts">${d.sites.some((x) => x.setUp) ? html`<button class="btn sm" type="button" data-act="copy" data-id="${s.id}">${svg("copy")}Copy setup from another site</button>` : ""}<a class="btn sm soft" href="${diarySetup(s.id)}">Open Setup</a></div>${slack(s)}</div></details>` : html`
          <details class="site glass" data-preserve-open="site-${s.id}"><summary><span class="ic acc">${svg("house")}</span><div><h3>${s.name}</h3><p>${s.address}</p></div><span class="pill ok">${svg("ok")}Set up</span>${svg("chev")}</summary><div class="site-content">
            <div class="sub">${svg("cal")}Kitchen Diary</div>
            ${kv("Fridges and freezers", s.diary.units)}${kv("Checks", `${s.diary.opening} opening · ${s.diary.closing} closing · ${s.diary.weekly} weekly`)}
            ${kv("Closed on", s.diary.closedDays.length ? s.diary.closedDays.join(", ") : "Open every day")}
            <div class="sub">${svg("clock")}Rota</div>
            ${kv("Usual hours", hoursText(s.rota))}${kv("Other days", other(s.rota))}${kv("Minimum on shift", plural(s.rota.minPeople, "person", "people"))}
            ${kv("People who work here", `${s.people}${s.anywhere ? `, plus ${s.anywhere} at any site` : ""}`)}
            <div class="acts"><a class="btn sm soft" href="${diarySetup(s.id)}">Diary Setup</a><a class="btn sm soft" href="#schedule/settings/${s.id}">Rota settings</a></div>${slack(s)}</div></details>`)}
      </div>
      </section>
      `;
  };

  const KIND = { diary: ["ok", "cal", "Diary"], rota: ["acc", "clock", "Rota"], account: ["warn", "user", "Accounts"], error: ["bad", "warn", "Errors"] };
  const activityIdentity = ({ kind, at, code, text, where }) => code || JSON.stringify([kind, at, text, where]);
  const activityReportText = row => row?.querySelector(".errdetail > pre")?.textContent;
  async function copyActivityReport(id, text) {
    if (!text) { toast("This event has no report to copy."); return; }
    try { await navigator.clipboard.writeText(text); toast("Copied the report for " + id); }
    catch { toast("Couldn't copy here: take a screenshot of the report instead."); }
  }
  function activityDetail({ kind, at, text, where, atLine, code }, compact = false) {
    const [tone, icon, label] = KIND[kind] || ["mut", "pulse", "Activity"];
    return html`${compact ? html`<header class="account-sheet-header"><h2 id="sheetTitle">Event details</h2><button class="btn soft" type="button" data-sheet="close" aria-label="Close event details">${svg("x")}</button></header>` : html`<header class="team-panel-head"><div><h2>Event details</h2></div></header>`}
      <div class="activity-detail-body"><div class="activity-detail-title"><span class="ic ${tone}">${svg(icon)}</span><h3>${text}</h3></div>
        ${kv("Type", label)}${kv("Date and time", `${dmy(Number(at))} · ${hm(Number(at))}`)}${where ? kv("Source", where) : ""}
        ${code ? kv("Reference", code) : ""}
        ${atLine ? html`<div class="kv stack"><span>Code location</span><code class="errat">${atLine}</code></div>` : ""}
        ${code ? html`<button class="btn sm soft" type="button" ${compact ? raw('data-sheet="copyerr"') : raw('data-act="copyerr"')} data-id="${code}">${svg("copy")}Copy report</button>` : ""}
      </div>`;
  }
  function selectActivity(control) {
    const row = control.closest(".activity-event"), detail = $("#activityDetail");
    const selected = $(".activity-view[aria-pressed=true]");
    if (!row || !detail || selected === control) return;
    selected?.setAttribute("aria-pressed", "false");
    control.setAttribute("aria-pressed", "true");
    put(detail, activityDetail(row.dataset));
    SC.reveal(detail.querySelector(".activity-detail-body"), { offset: 3 });
  }

  VIEWS.activity = async read => {
    const invalidRange = S.activityFrom && S.activityTo && S.activityFrom > S.activityTo;
    const params = new URLSearchParams({ kind: S.feed });
    if (S.fq.trim()) params.set("q", S.fq.trim());
    if (S.activityFrom) params.set("from", S.activityFrom);
    if (S.activityTo) params.set("to", S.activityTo);
    const items = invalidRange ? [] : (await read("/api/admin/activity?" + params)).items;
    const filters = html`
      ${head("Activity", "Review recent changes and errors across the business.")}
      <div class="activity-type-rail" role="group" aria-label="Activity type">${[["all", "Timeline"], ["diary", "Diary"], ["rota", "Rota"], ["account", "Accounts"], ["errors", "Errors"]].map(([k, t]) => html`<button type="button" aria-pressed="${String(S.feed === k)}" data-feed="${k}">${t}</button>`)}</div>
      <div class="toolbar glass activity-tools team-toolbar">
        <label class="search">${svg("search")}<input id="fq" type="search" placeholder="${S.feed === "errors" ? "Reference, app or device" : "Search a name or site"}" aria-label="Search activity" maxlength="120" value="${S.fq}"></label>
        <div class="row activity-dates"><label class="field"><span class="fl">From</span><input id="activityFrom" type="date" aria-label="Activity from date" value="${S.activityFrom}"></label><label class="field"><span class="fl">To</span><input id="activityTo" type="date" aria-label="Activity to date" ${invalidRange ? raw('aria-invalid="true" aria-describedby="activityRangeError"') : ""} value="${S.activityTo}"></label>${S.activityFrom || S.activityTo ? html`<button class="btn sm soft" type="button" data-act="activity-clear">Clear dates</button>` : ""}</div>
        ${invalidRange ? html`<p class="activity-range-error" id="activityRangeError" role="alert">Choose an end date on or after the start date.</p>` : ""}
      </div>`;
    if (invalidRange) return filters;
    const groups = [], today = dayKey(Date.now()), yesterday = SC.addDays(today, -1);
    let lastDay;
    for (const item of items) {
      const day = dayKey(item.at);
      if (day !== lastDay) {
        groups.push([day === today ? "Today" : day === yesterday ? "Yesterday" : activityDay(item.at), []]);
        lastDay = day;
      }
      groups[groups.length - 1][1].push(item);
    }
    const inspected = $(".activity-view[aria-pressed=true]")?.dataset.id;
    const selected = (inspected && items.find(item => activityIdentity(item) === inspected)) || items[0];
    return html`${filters}
      <div class="team-columns activity-workspace">
        <section class="group glass team-panel activity-events">${workspacePanelHead("Audit history", "", plural(items.length, "event"))}
          ${groups.length ? groups.map(([label, list]) => html`<section class="activity-day"><h3 class="day">${label}</h3><div class="group">${list.map((i) => {
            const [tone, icon] = KIND[i.kind] || ["mut", "pulse"];
            return html`<div class="item activity-event${i.report ? " haserr" : ""}" data-kind="${i.kind}" data-at="${i.at}" data-text="${i.text}" data-where="${i.where}" data-at-line="${i.at_line}" data-code="${i.code}">
              <span class="ic ${tone}">${svg(icon)}</span><span class="tx"><b class="plain">${i.text}</b><span>${i.where}</span>${i.at_line ? html`<span class="errat">${i.at_line}</span>` : ""}</span><span class="end time">${hm(i.at)}</span>
              <button class="btn soft activity-view" type="button" data-act="activity-view" data-id="${activityIdentity(i)}" aria-label="Inspect event: ${i.text}" aria-pressed="${i === selected}" aria-controls="activityDetail">${svg("chev")}</button>
              <button class="btn soft activity-open" type="button" data-act="activity-open" data-id="${activityIdentity(i)}" aria-label="Inspect event: ${i.text}" aria-haspopup="dialog">${svg("chev")}</button>
              ${i.report ? html`<details class="errdetail" data-preserve-open="report-${i.code}"><summary>Report</summary><pre>${i.report}</pre><div class="errfoot"><button class="btn sm soft" type="button" data-act="copyerr" data-id="${i.code}">Copy report</button></div></details>` : ""}
            </div>`;
          })}</div></section>`)
          : html`<div class="empty">${svg("pulse")}<span>${S.fq || S.activityFrom || S.activityTo ? "No matching activity." : S.feed === "errors" ? "No errors in the last 30 days." : "Nothing yet."}</span></div>`}
        </section>
        ${selected ? html`<aside class="group glass team-panel activity-detail" id="activityDetail" aria-live="polite">${activityDetail({ ...selected, atLine: selected.at_line })}</aside>` : ""}
      </div>
      <p class="hint">${S.feed === "errors" ? "Errors from staff devices (a page that crashed, or a file that didn't load) and from the server. The same error on the same page is counted, not repeated, and keeps the same code (E-…), which is also what staff see on the screen when it happens: search for it here. Open Report and screenshot or copy it to get it fixed. Kept 30 days." : "Diary entries show each record's latest change. Account changes are kept for about a year."}</p>`;
  };

  VIEWS.security = async read => {
    const d = await read(pageReadPaths.security);
    S.locked = d.locked.length; renderNav();
    return html`
      ${head("Security", "Review sign-ins and manage account access.")}
      <div class="stats team-security-stats">
        <div class="stat glass"><span class="k">${svg("lock")}Locked now</span><span class="v">${d.locked.length}</span><span class="s">${d.locked.length ? d.locked.map((l) => l.name).join(", ") : "No one"}</span></div>
        <div class="stat glass"><span class="k">${svg("warn")}Failed sign-ins</span><span class="v">${d.failed24h}</span><span class="s">Last 24 hours</span></div>
        <div class="stat glass"><span class="k">${svg("key")}Quick PINs</span><span class="v">${d.quickPins}</span><span class="s">People using one</span></div>
        <div class="stat glass"><span class="k">${svg("shield")}Admins</span><span class="v">${d.admins}</span><span class="s">${d.switchedOff ? `${plural(d.switchedOff, "account")} switched off` : "Active admin accounts"}</span></div>
      </div>
      <div class="team-columns">
      <div class="team-stack">
      <section class="group glass team-panel">${workspacePanelHead("Locked accounts", "", String(d.locked.length))}${d.locked.length ? d.locked.map((l) => html`
        <div class="item has-action"><span class="av" aria-hidden="true">${ini(l.name)}</span><span class="tx"><b>${l.name}</b><span>Unlocks by itself at ${hm(l.until)}.${l.pinOff ? " Their quick PIN is switched off." : ""}</span></span><span class="end"><button class="btn sm soft" type="button" data-act="unlock" data-id="${l.id}">Unlock</button></span></div>`) : html`<div class="empty">${svg("ok")}<span>No accounts are locked.</span></div>`}</section>
      <section class="group glass team-panel">${workspacePanelHead("Recent failed sign-ins", "Last 24 hours")}${d.recentFailed.length ? d.recentFailed.map((f) => html`
        <div class="item"><span class="ic warn">${svg("warn")}</span><span class="tx"><b class="plain">${f.text}</b></span><span class="end time">${hm(f.at)}</span></div>`) : html`<div class="empty">${svg("shield")}<span>No recent failed sign-ins.</span></div>`}</section>
      </div>
      <div class="team-stack">
      <details class="group glass team-panel system-protections" data-preserve-open="protections"><summary class="item"><span class="ic ok">${svg("shield")}</span><span>Protections</span>${svg("chev")}</summary>
      <div class="group">
        ${[["Lockouts", "5 wrong passwords or PINs lock an account for 10 minutes; wrong PINs also switch the PIN off"], ["Sign-in limits", "30 failed attempts per connection every 15 minutes"], ["Script lock-down", "Only the site's own code can run on its pages"], ["Nightly backups", "Every night at 03:17, the last 30 kept"]]
          .map(([t, s]) => html`<div class="item"><span class="ic ok">${svg("ok")}</span><span class="tx"><b>${t}</b><span>${s}</span></span><span class="end"><span class="pill ok">On</span></span></div>`)}
      </div>
      </details>
      <section class="group glass team-panel system-actions">${workspacePanelHead("Controls for all accounts")}
        <div class="item has-action"><span class="ic warn">${svg("key")}</span><span class="tx"><b>Reset all quick PINs</b><span>For example when an iPad is lost. People set a new PIN after signing in with their password.</span></span><span class="end"><button class="btn sm soft" type="button" data-act="resetpins">Reset quick PINs</button></span></div>
        <div class="item has-action"><span class="ic bad">${svg("out")}</span><span class="tx"><b>Sign everyone out</b><span>Ends every session on every device, including yours.</span></span><span class="end"><button class="btn sm bad" type="button" data-act="signoutall">Sign everyone out</button></span></div>
      </section></div></div>`;
  };

  function payrollView(params) {
    const mon = new Date(monday(londonToday()) + "T00:00:00Z");
    const weeks = Array.from({ length: 8 }, (_, i) => { const w = new Date(mon); w.setUTCDate(w.getUTCDate() - 7 * i); return w.toISOString().slice(0, 10); });
    // Payroll months (the owner's request, 18 Nov 2026): this month and the 11 before; early in a month, last month is
    // the one being paid, so it's chosen first.
    const thisMonth = londonToday().slice(0, 7);
    const months = Array.from({ length: 12 }, (_, i) => { const d = new Date(Date.UTC(Number(thisMonth.slice(0, 4)), Number(thisMonth.slice(5, 7)) - 1 - i, 1)); return d.toISOString().slice(0, 7); });
    const chosen = params.get("period") || "";
    const pickMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(chosen) ? chosen : Number(londonToday().slice(8, 10)) <= 10 ? months[1] : months[0];
    const pickWeek = /^\d{4}-\d{2}-\d{2}$/.test(chosen) && Number.isFinite(Date.parse(chosen)) ? chosen : weeks[0];
    if (!months.includes(pickMonth)) months.unshift(pickMonth);
    if (!weeks.includes(pickWeek)) weeks.unshift(pickWeek);
    const periodMonth = stamp({month:"long", year:"numeric", timeZone:"UTC"});
    const monthName = m => periodMonth(m + "-01T12:00:00Z");
    const hoursMode = chosen ? params.get("mode") === "week" ? "week" : "month" : S.hoursMode || "month";
    S.hoursMode = hoursMode;
    const rota = new URL("#schedule/hours" + (hoursMode === "week" ? "/week/" + pickWeek : ""), location.href);
    return html`<div id="paymentHubPayroll" class="ph-payroll-review" data-rota-hours="${rota.href}" data-payroll-loaded="${String(!!chosen)}">
      <section class="group glass iw-panel ph-payroll-queue" aria-label="Payroll review"><div class="item has-action"><span class="ic acc">${svg("clock")}</span><span class="tx"><b>Hours for payroll</b><span id="hoursHint">${hoursMode === "month" ? "Review and sign off hours and paid leave for a calendar month" : "Review and sign off hours and paid leave for a week"}</span>
          <span class="inline"><span class="seg" role="group" aria-label="Payroll period">${[["month", "Month"], ["week", "Week"]].map(([v, t]) => html`<button type="button" data-act="hours-mode" data-id="${v}" aria-pressed="${String(v === hoursMode)}">${t}</button>`)}</span>
            <span class="inline" id="hoursMonthPick" ${hoursMode === "month" ? "" : raw("hidden")}><label class="fl" for="hoursMonth">Month</label><select id="hoursMonth">${months.map(m => html`<option value="${m}" ${m === pickMonth ? raw("selected") : ""}>${monthName(m)}</option>`)}</select></span>
            <span class="inline" id="hoursWeekPick" ${hoursMode === "week" ? "" : raw("hidden")}><label class="fl" for="hoursWeek">Week of</label><select id="hoursWeek">${weeks.map(w => html`<option value="${w}" ${w === pickWeek ? raw("selected") : ""}>${isoShort(w)}</option>`)}</select></span></span></span>
          <span class="end"><button class="btn sm soft" type="button" data-act="hours">Review payroll</button></span></div>
        <div data-ph-payroll-people></div>
        ${chosen ? html`<footer class="ph-work-footer"><button class="btn sm soft" type="button" data-ph-payroll-show>Payroll CSV</button><a class="btn sm soft" href="${rota.href}">Weekly rota hours</a></footer>` : ""}
        <p class="hint ph-payroll-private-notice">Employee names and hours are hidden on this screen.</p>
      </section><section class="group glass iw-panel ph-payroll-detail" aria-labelledby="phPayrollTitle" data-ph-payroll-detail></section></div>`;
  }

  const systemHealthCards = [
    ["backups", "Backups", "db", [{ label: "View backups", href: "#settings/data" }]],
    ["orders", "Wholesale orders", "coffee", [{ label: "Open orders", href: "#wholesale/orders/all" }]],
    ["quickbooks", "QuickBooks invoice sync", "doc", [
      { label: "Financial health", href: "#payment-hub/reconciliation" },
      { label: "Connection settings", href: "#settings/quickbooks" },
    ]],
    ["receipts", "QuickBooks receipt sync", "dl", [{ label: "Review receipt sync", href: "#payment-hub/payments?tool=receipt-sync" }]],
    ["notifications", "Notifications", "mail", [
      { label: "Review notification delivery", action: "wh-order-emails" },
      { label: "Staff notification settings", href: "#settings/notifications" },
    ]],
    ["background", "Background jobs", "pulse", [{ label: "View recorded errors", action: "system-health-errors" }]],
    ["shipping", "Royal Mail tracking", "bag", [{ label: "Review parcel tracking", href: "#wholesale/royal-mail/tracking" }]],
  ];
  const systemHealthStates = {
    current: ["Current", "ok"],
    attention: ["Needs attention", "bad"],
    stale: ["Stale", "warn"],
    limited: ["Limited evidence", "mut"],
    unknown: ["Unknown", "mut"],
    unavailable: ["Unavailable", "warn"],
  };
  const systemHealthDate = new Intl.DateTimeFormat("en-GB", { ...LON, dateStyle: "medium", timeStyle: "short" });
  const systemHealthTime = at => html`<time datetime="${new Date(at).toISOString()}">${systemHealthDate.format(at)}</time>`;

  VIEWS.reliability = async read => {
    const data = await read("/api/admin/reliability");
    const active = $(".rel-tabs [aria-pressed=true]")?.dataset.id || "services";
    return window.AdminReliability({ html, svg, head, cards: systemHealthCards, states: systemHealthStates, time: systemHealthTime }, data, active);
  };

  VIEWS.parts = () => html`${head("Shared parts", "Everything the sites are made of, in light and dark. Nothing here is real, and nothing is saved.")}<div id="sharedParts"></div>`;

  VIEWS["system-health"] = async read => {
    const { checkedAt, checks } = await read("/api/admin/system-health");
    const attention = Object.values(checks).filter(check => check.state === "attention" || check.state === "stale").length;
    const unavailable = Object.values(checks).filter(check => check.state === "unavailable").length;
    const priority = { attention: 0, unavailable: 1, stale: 2, unknown: 3, limited: 3, current: 4 };
    const ordered = [...systemHealthCards].sort(([a], [b]) => priority[checks[a].state] - priority[checks[b].state]);
    return html`
      ${head("System health", "Refresh reads saved records. Open a source to investigate.", html`<button class="btn soft health-refresh" type="button" data-act="system-health-refresh">${svg("refresh")}Refresh checks</button>`)}
      <div class="health-snapshot" id="systemHealthSnapshot">
        <p role="status">Checked ${systemHealthTime(checkedAt)} UK time${attention ? ` · ${plural(attention, "check")} to review` : ""}${unavailable ? ` · ${plural(unavailable, "source")} unavailable` : ""}</p>
        <p id="systemHealthRefreshError" role="alert"></p>
      </div>
      <div class="health-grid">
        ${ordered.map(([id, title, icon, links]) => {
          const { state, detail, evidence, jobs, workers } = checks[id];
          const [status, tone] = systemHealthStates[state];
          return html`<section class="glass health-card" aria-labelledby="health-${id}">
            <header><span class="ic ${tone}" aria-hidden="true">${svg(icon)}</span><h2 id="health-${id}">${title}</h2><span class="pill ${tone}">${status}</span></header>
            <p>${detail}</p>
            ${evidence ? html`<p class="health-evidence">${evidence.label} · ${systemHealthTime(evidence.at)}</p>` : ""}
            ${jobs?.length ? html`<details class="health-job-runs" data-preserve-open="scheduled-job-runs">
              <summary>Scheduled job outcomes ${svg("chev")}</summary>
              <p>Times show when the scheduled task finished. Payment and delivery checks show separate provider evidence.</p>
              <ul>${jobs.map(job => html`<li>
                <header><strong>${job.label}</strong><span class="health-job-status" data-state="${job.state}">${{
                  attention: "Failed", stale: "Stale", overdue: "Missing run", missing: "No run observed", current: "Completed", skipped: "Skipped",
                }[job.state]}</span></header>
                <dl><div><dt>Last success</dt><dd>${job.lastSuccess ? systemHealthTime(job.lastSuccess) : "None observed"}</dd></div>
                  <div><dt>Last failure</dt><dd>${job.lastFailure ? systemHealthTime(job.lastFailure) : "None observed"}</dd></div></dl>
              </li>`)}</ul>
            </details>` : ""}
            ${workers?.length ? html`<details class="health-job-runs">
              <summary>Private provider workers ${svg("chev")}</summary>
              <ul>${workers.map(worker => html`<li><header><strong>${worker.label}</strong>
                <span class="health-job-status" data-state="${worker.ready ? "current" : "attention"}">${worker.ready ? "Ready" : "Unavailable"}</span></header>
                <dl><div><dt>Worker version</dt><dd>${worker.version || "Unavailable"}</dd></div></dl></li>`)}</ul>
            </details>` : ""}
            <div class="health-actions">${links.map(({ label, href, action }) => href
              ? html`<a class="btn sm soft" href="${href}">${label}${svg("chev")}</a>`
              : html`<button class="btn sm soft" type="button" data-act="${action}">${label}${svg("chev")}</button>`)}
            </div>
          </section>`;
        })}
      </div>`;
  };

  VIEWS.data = async read => {
    const d = await read(pageReadPaths.data);
    const today = dayKey(Date.now());
    const monthAgo = SC.addDays(today, -30);
    const recent = 10;
    const backupTime = new Intl.DateTimeFormat("en-GB", { ...LON, dateStyle:"medium", timeStyle:"medium" });
    const backupRow = b => {
      const stamp = backupTime.format(b.at);
      return html`<div class="item has-action"><span class="ic mut">${svg("db")}</span>
        <span class="tx"><b>${stamp}</b><span>${b.by === "daily" ? "Nightly" : `Made by ${b.by}`} · ${Math.max(1, Math.round(b.bytes / 1024))} KB · ${b.docs.toLocaleString("en-GB")} diary records</span></span>
        <span class="end"><a class="btn sm soft" href="/api/admin/backups/${b.id}" aria-label="Download backup from ${stamp}" download>${svg("dl")}Download</a></span></div>`;
    };
    return html`
      ${head("Backups & exports", "Download nightly backups and operating records.", html`<button class="btn" type="button" data-act="backup">${svg("db")}Back up now</button>`)}
      <div class="team-columns backup-workspace">
      <section class="group glass team-panel backup-history">${workspacePanelHead("Backup history", "", `${d.backups.length} of ${d.keep} kept`)}
        <div class="item backup-latest"><span class="ic ${d.backups.length ? "ok" : "warn"}">${svg("db")}</span><span class="tx"><b>${d.backups.length ? "Last completed backup" : "No completed backup"}</b><span>${d.backups.length ? cap(when(d.backups[0].at)) : "Use Back up now to create the first copy."}</span></span></div>
        ${d.backups.slice(0, recent).map(backupRow)}
        ${d.backups.length > recent ? html`<details class="backup-older" data-preserve-open="older-backups">
          <summary class="item"><span class="tx"><b>Older backups (${d.backups.length - recent})</b></span>${svg("chev")}</summary>
          ${d.backups.slice(recent).map(backupRow)}
        </details>` : ""}
        <p class="team-panel-note">Backups contain the diary, rota, wholesale and account records. Passwords and allergen PDFs are excluded.</p>
      </section>
      <section class="group glass team-panel backup-exports">${workspacePanelHead("Exports")}
        <a class="item" href="#payment-hub/reconciliation?tool=payroll"><span class="ic acc">${svg("clock")}</span><span class="tx"><b>Payroll review and CSV</b><span>People</span></span><span class="end"><span class="chev">${svg("chev")}</span></span></a>
        <div class="item has-action"><span class="ic acc">${svg("clock")}</span><span class="tx"><b>All shifts</b><span>Rota · CSV, planned and as worked</span>
          <span class="export-dates"><label><span>From</span><input type="date" id="shFrom" value="${monthAgo}" aria-label="From"></label><label><span>To</span><input type="date" id="shTo" value="${today}" aria-label="To"></label></span></span>
          <span class="end"><button class="btn sm soft" type="button" data-act="shifts" aria-label="Download all shifts CSV">${svg("dl")}Download</button></span></div>
        <div class="item has-action"><span class="ic warn">${svg("people")}</span><span class="tx"><b>People</b><span>Accounts · CSV of names, roles, sites and contracted hours. Never passwords.</span></span>
          <span class="end"><a class="btn sm soft" href="/api/admin/export/people.csv" aria-label="Download people CSV" download>${svg("dl")}CSV</a></span></div>
        <div class="item has-action"><span class="ic ok">${svg("cal")}</span><span class="tx"><b>EHO inspection pack</b><span>Kitchen Diary · a PDF for a period and a site, from EHO inspection mode</span></span>
          <span class="end"><a class="btn sm soft" href="${S.links.diary}#inspect">Open</a></span></div>
      </section></div>`;
  };

  VIEWS.more = async () => html`
    <header class="admin-more-heading"><h1>More</h1><button class="btn soft" type="button" data-act="admin-personalise" aria-haspopup="dialog">${svg("tune")}Personalise</button></header>
    <nav class="admin-more-tools" aria-label="Dashboard tools">
      <button class="btn soft" type="button" data-act="admin-reports" aria-haspopup="dialog">${svg("chart")}Reports</button>
      <button class="btn soft" type="button" data-act="admin-theme" aria-haspopup="dialog">${svg("moon")}Theme</button>
    </nav>
    ${NAV_GROUPS.map(([title, items], index) => html`<section class="more-section" aria-labelledby="moreGroup${index}">
      <h2 class="label" id="moreGroup${index}">${title}</h2>
      <div class="more-grid ${title === "Work" ? "more-work" : ""}">
        ${items.filter(([id]) => !TABS.some(([tab]) => tab === id)).map(([id, name, icon]) => html`
          <button class="glass more-link" type="button" data-go="${id}"><span class="ic acc" aria-hidden="true">${svg(icon)}</span><span>${id === "people" ? "Team" : name}</span>${navBadge(id)}</button>`)}
        ${title === "Work" ? [["intelligence","Customer intelligence","pulse"],["followups","Follow-ups","cal"]].map(([route,name,icon]) => html`
          <a class="glass more-link" href="#crm/${route}"><span class="ic acc">${svg(icon)}</span><span>${name}</span></a>`) : ""}
        ${title === "Work" ? [["royal-mail", "Royal Mail", "parcel"], ["insights", "Wholesale insights", "chart"]].map(([id, name, icon]) => html`
          <button class="glass more-link" type="button" data-act="wh-tab" data-id="${id}"><span class="ic acc" aria-hidden="true">${svg(icon)}</span><span>${name}</span></button>`) : ""}
      </div>
    </section>`)}
    <section class="more-section" aria-labelledby="moreStaff">
      <h2 class="label" id="moreStaff">Staff workspaces</h2>
      <div class="group glass">
        ${[[S.links.diary, "Kitchen Diary", "cal"], [S.links.rota, "Staff rota", "clock"], [S.staffOrdersUrl, "Staff Wholesale", "coffee"]].map(([href, title, icon]) => html`
          <a class="item" href="${href}"><span class="ic acc">${svg(icon)}</span><span class="tx"><b>${title}</b></span><span class="end"><span class="chev">${svg("chev")}</span></span></a>`)}
      </div>
    </section>
    <section class="more-section more-account" aria-labelledby="moreAccount">
      <h2 class="label" id="moreAccount">Account</h2>
      <div class="group glass"><div class="item has-action"><button type="button" id="meBtn" class="av" data-act="admin-account" aria-label="${ini(S.me.name)} · Signed in as ${S.me.name}" aria-haspopup="dialog">${ini(S.me.name)}</button><span class="tx"><b>${S.me.name}</b><span>Admin</span></span><span class="end"><button class="btn sm soft" type="button" data-act="logout">Sign out</button></span></div></div>
    </section>`;

  /* ---------- actions ---------- */
  const person = (id) => (cache.people || []).find((p) => p.id === id);
  const usernameFrom = (name) => name.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, ".").replace(/[^a-z0-9._-]/g, "").slice(0, 32);

  function teamForm(title, fields, submit = "Save", errorId = "fErr") {
    return html`<form class="sheetform" novalidate>
      <h2 id="sheetTitle">${title}</h2>
      <div class="sheetform-body">${fields}</div>
      <footer class="sheetform-actions">
        <p class="err" id="${errorId}" role="alert"></p>
        <div class="row"><button class="btn soft" type="button" data-sheet="close">Cancel</button>
          ${submit ? html`<button class="btn" type="submit">${submit}</button>` : ""}</div>
      </footer></form>`;
  }

  function personForm({ title, p, submit }) {
    return teamForm(title, html`
      <div class="field"><label for="fName">Name (shown on records)</label><input id="fName" maxlength="60" autocapitalize="words" required value="${p ? p.name : ""}" placeholder="e.g. Sam Patel"></div>
      <div class="field"><label for="fUser">Username</label><input id="fUser" maxlength="32" autocapitalize="none" autocorrect="off" spellcheck="false" required value="${p ? p.username : ""}" placeholder="e.g. sam.patel"></div>
      <div class="field"><label for="fEmail">Email (for rota emails, optional)</label><input id="fEmail" type="email" maxlength="254" autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="off" value="${p && p.email ? p.email : ""}" placeholder="e.g. sam@example.com"></div>
      <div class="field"><label for="fRole">Role</label><select id="fRole">${["staff", "manager", "admin"].map((r) => html`<option value="${r}" ${(p ? p.role : "staff") === r ? raw("selected") : ""}>${ROLE[r]}</option>`)}</select></div>
      ${p ? "" : html`<div class="field"><label for="fPw">Temporary password (optional)</label><input id="fPw" maxlength="128" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="Leave blank to create one"></div>`}
      ${p ? "" : html`<p>They sign in with the username and the temporary password, then choose their own. If they've recorded entries before, use exactly the same name to keep their history together.</p>`}`, submit);
  }

  const ownsAdminForm = form => !scrim.hidden && sheet.contains(form);
  function reportAdminFormError(form, error) {
    if (ownsAdminForm(form)) form.querySelector("#fErr").textContent = error.message;
    else toast(error.message);
  }

  async function addPerson() {
    openSheet(personForm({ title: "Add a person", submit: "Add person" }), async (act, form) => {
      if (act !== "submit") return;
      const owner = S.me, visit = seq;
      const name = $("#fName").value.trim(), username = $("#fUser").value.trim(), role = $("#fRole").value, password = $("#fPw").value.trim(), email = $("#fEmail").value.trim();
      try {
        const r = await api("POST", "/api/admin/users", { name, username, role, ...(password ? { password } : {}), ...(email ? { email } : {}) });
        if (S.me !== owner) return;
        if (ownsAdminForm(form)) {
          S.open = r.user.id;
          if (r.password) showPassword(r.user.name, r.user.username, r.password);
          else { closeSheet(); toast(`${r.user.name} added. They sign in with the password you chose.`); }
        } else {
          toast(r.password ? `${r.user.name} was added. Create a new temporary password from their account to share it.` : `${r.user.name} was added.`);
        }
        if (seq === visit && S.page === "people") reload();
      } catch (e) { if (S.me === owner) reportAdminFormError(form, e); }
    });
    let touched = false;
    $("#fUser").addEventListener("input", () => { touched = true; });
    $("#fName").addEventListener("input", () => { if (!touched) $("#fUser").value = usernameFrom($("#fName").value); });
  }

  function editPerson(p) {
    openSheet(personForm({ title: `Edit ${p.name}`, p, submit: "Save" }), async (act, form) => {
      if (act !== "submit") return;
      const owner = S.me, visit = seq;
      const body = {};
      const name = $("#fName").value.trim(), username = $("#fUser").value.trim(), role = $("#fRole").value;
      if (name !== p.name) body.name = name;
      if (username !== p.username) body.username = username;
      if (role !== p.role) body.role = role;
      const email = $("#fEmail").value.trim();
      if (email !== (p.email || "")) body.email = email;
      if (!Object.keys(body).length) { closeSheet(); return; }
      try {
        await api("PATCH", `/api/admin/users/${p.id}`, body);
        if (S.me !== owner) return;
        if (ownsAdminForm(form)) closeSheet();
        if (p.id === owner.id && (body.name || body.role)) { location.replace("/signin"); return; }
        toast("Saved");
        if (seq === visit) reload();
      } catch (e) { if (S.me === owner) reportAdminFormError(form, e); }
    });
  }

  // The private staff profile (src/profile.ts): admins set the start date and can correct the rest.
  function editProfile(p, opener) {
    const pr = p.profile;
    openSheet(teamForm("Edit staff profile", html`
      <p>${p.name} · Visible to this person and admins</p>
      <label class="field"><span class="fl">Start date</span><input id="fStart" type="date" value="${pr.startDate || ""}"></label>
      <label class="field"><span class="fl">Contact number</span><input id="fPhone" type="tel" autocomplete="off" maxlength="30" value="${pr.phone}"></label>
      <label class="field"><span class="fl">Contact email (rota emails go here too)</span><input id="fPEmail" type="email" autocomplete="off" maxlength="254" value="${p.email || ""}"></label>
      <label class="field"><span class="fl">Home address</span><textarea id="fAddress" rows="4" maxlength="300">${pr.address}</textarea></label>`),
    async (act, form) => {
      if (act !== "submit") return;
      const owner = S.me, visit = seq;
      const body = {}, start = $("#fStart").value, phone = $("#fPhone").value.trim(), email = $("#fPEmail").value.trim(), address = $("#fAddress").value.trim();
      if (start !== (pr.startDate || "")) body.startDate = start;
      if (phone !== pr.phone) body.phone = phone;
      if (email !== (p.email || "")) body.email = email;
      if (address !== pr.address) body.address = address;
      if (!Object.keys(body).length) { closeSheet(); return; }
      try {
        await api("PATCH", `/api/admin/users/${p.id}`, body);
        if (S.me !== owner) return;
        if (ownsAdminForm(form)) closeSheet();
        toast("Saved");
        if (seq === visit) reload();
      } catch (e) { if (S.me === owner) reportAdminFormError(form, e); }
    }, opener);
  }

  let orderAccessRequest = 0;
  async function editOrderAccess(p, opener) {
    const visit = seq, modal = sheetVersion, request = ++orderAccessRequest;
    const current = () => visit === seq && modal === sheetVersion && request === orderAccessRequest;
    try {
      const access = await api("GET", `/api/admin/users/${p.id}/orders-access`);
      if (!current() || !(S.page === "people" && S.open === p.id || S.page === "settings" && settingsTopic === "access")) return;
      openSheet(teamForm("Wholesale orders access", html`
        <p>${p.name}</p>
        <p class="hint">View orders and overdue-account warnings; update order statuses, notes and tracking; manage tabs; and print packing lists and bag totals.</p>
        <p class="hint">Includes customer contact and delivery details. This does not grant access to Admin or employee information.</p>
        <fieldset id="orderAccessControls" ${access.inherited?raw("disabled"):""}><label class="checkrow"><input id="orderAccessEnabled" type="checkbox" ${access.enabled?raw("checked"):""}><span>Allow wholesale orders dashboard</span></label></fieldset>
        ${access.inherited?html`<p class="hint">Admins already have access through their role.</p>`:""}`, access.inherited ? null : "Save access", "orderAccessErr"),async(act,element)=>{
        if(act!=="submit"||access.inherited)return;
        const form=element.closest("form"),controls=form.querySelector("#orderAccessControls"),enabled=form.querySelector("#orderAccessEnabled").checked;
        controls.disabled=true;
        try{await api("PUT",`/api/admin/users/${p.id}/orders-access`,{ifVersion:access.version,enabled});if(form.isConnected)closeSheet();toast(enabled?"Wholesale orders access enabled. Refresh the staff page to see the menu.":"Wholesale orders access removed.");}
        catch(error){if(form.isConnected){form.querySelector("#orderAccessErr").textContent=error.message;controls.disabled=false}else toast("Reopen wholesale orders access to check the saved setting.");}
      }, opener);
    }catch(error){if(current())toast(error.message);}
  }

  // The managers' Monday summary (src/email/weekly.ts): on or off, and which sites, for each manager and admin.
  function summaryText(p) {
    if (!(p.hasEmail ?? p.email)) return "No email address";
    if (!p.emailPrefs || !p.emailPrefs.weekly) return "Off";
    const all = !p.weeklySites || p.weeklySites.length === SITES.length;
    return all ? "On · all sites" : "On · " + SITES.filter(([id]) => p.weeklySites.includes(id)).map(([, n]) => n).join(", ");
  }
  function editSummary(p) {
    const on = !!(p.emailPrefs && p.emailPrefs.weekly), sites = p.weeklySites || SITES.map(([id]) => id);
    openSheet(teamForm(`${p.name}'s Monday summary`, html`
      <p>Every Monday at 07:30: what needs them at their sites, and last week's diary.${(p.hasEmail ?? p.email) ? "" : " They need an email address first."}</p>
      <label class="checkrow"><input type="checkbox" id="fWeekly" ${on ? raw("checked") : ""}> Send ${p.name.split(" ")[0]} the Monday summary</label>
      <div class="field"><span class="fl">Sites it covers</span><div class="checks">${SITES.map(([id, n]) => html`<label><input type="checkbox" name="wsite" value="${id}" ${sites.includes(id) ? raw("checked") : ""}>${n}</label>`)}</div></div>`),
    async (act, form) => {
      if (act !== "submit") return;
      const owner = S.me, visit = seq;
      const chosen = [...form.querySelectorAll("input[name=wsite]:checked")].map((i) => i.value);
      const weekly = $("#fWeekly").checked;
      if (weekly && !chosen.length) { $("#fErr").textContent = "Choose at least one site, or switch it off."; return; }
      try {
        await api("PATCH", `/api/admin/users/${p.id}`, { emailPrefs: { weekly }, ...(chosen.length ? { weeklySites: chosen } : {}) });
        if (S.me !== owner) return;
        if (ownsAdminForm(form)) closeSheet();
        toast("Saved");
        if (seq === visit) reload();
      } catch (e) { if (S.me === owner) reportAdminFormError(form, e); }
    });
  }

  function editAvailability(p, opener) {
    const pat = p.rota.pattern || {};
    const mode = (v) => (v === "off" ? "off" : v && typeof v === "object" ? "times" : "any");
    const siteNote = (primary) => primary
      ? "Shifts can be assigned at the primary site and any sites selected here."
      : "With no primary site, staff can work at the selected sites or at any site if none are selected.";
    openSheet(teamForm("Work sites and availability", html`
      <fieldset class="availability-fields">
      <p>${p.name}</p>
      <label class="field"><span class="fl">Primary site</span><select id="fPrimary"><option value="">Not set</option>${ROTA_SITES.map(([id, n]) => html`<option value="${id}" ${p.rota.primarySite === id ? raw("selected") : ""}>${n}</option>`)}</select></label>
      <fieldset class="site-options"><legend>Can also work at</legend><div class="checks">${ROTA_SITES.map(([id, n]) => html`<label ${p.rota.primarySite === id ? raw("hidden") : ""}><input type="checkbox" value="${id}" ${p.rota.sites.includes(id) ? raw("checked") : ""}>${n}</label>`)}</div></fieldset>
      <p class="hint" id="fSitesNote">${siteNote(p.rota.primarySite)}</p>
      <h3 class="availability-heading">When they can work</h3>
      <p class="hint">Only this person and admins can see their availability.</p>
      <div class="avail">${DAYS.map(([k, , full]) => { const v = pat[k], m = mode(v); return html`
        <div class="arow" data-day="${k}"><b>${full.slice(0, 3)}</b>
          <div class="seg" role="group" aria-label="${full}">${[["any", "Any time"], ["times", "Times"], ["off", "Can't work"]].map(([mk, t]) => html`<button type="button" data-sheet="mode" data-mode="${mk}" aria-pressed="${String(m === mk)}">${t}</button>`)}</div>
          <div class="times" ${m === "times" ? "" : raw("hidden")}><input type="time" aria-label="${full} from" value="${v && v.from ? v.from : ""}"><span>to</span><input type="time" aria-label="${full} until" value="${v && v.to ? v.to : ""}"></div>
        </div>`; })}</div>
      </fieldset>`),
    async (act, el) => {
      if (act === "mode") {
        const row = el.closest(".arow");
        row.querySelectorAll(".seg button").forEach((b) => b.setAttribute("aria-pressed", String(b === el)));
        row.querySelector(".times").hidden = el.dataset.mode !== "times";
        return;
      }
      if (act !== "submit") return;
      const form = el, owner = S.me, visit = seq;
      const pattern = {};
      form.querySelectorAll(".arow").forEach((row) => {
        const m = row.querySelector('.seg button[aria-pressed="true"]').dataset.mode;
        const [a, b] = row.querySelectorAll(".times input");
        pattern[row.dataset.day] = m === "off" ? "off" : m === "times" ? { from: a.value, to: b.value } : "any";
      });
      const primarySite = form.querySelector("#fPrimary").value || null;
      const sites = [...form.querySelectorAll(".site-options input:checked")].map((i) => i.value).filter((v) => v !== primarySite);
      const fields = form.querySelector(".availability-fields");
      const heading = form.querySelector("#sheetTitle");
      fields.disabled = true;
      form.querySelector("#fErr").textContent = "";
      heading.focus({ preventScroll: true });
      try {
        await api("PUT", `/api/rota/people/${p.id}`, { pattern, sites, primarySite });
        if (S.me !== owner) return;
        delete cache.peopleData;
        if (ownsAdminForm(form)) closeSheet();
        toast("Saved");
        if (seq === visit) reload();
      } catch (e) {
        if (S.me !== owner) return;
        reportAdminFormError(form, e);
        if (ownsAdminForm(form) && document.activeElement === heading) {
          const save = form.querySelector('button[type="submit"]');
          save.disabled = false;
          save.focus({ preventScroll: true });
        }
      } finally { fields.disabled = false; }
    }, opener);
    // The primary site isn't offered again under "Can also work at".
    const primary = $("#fPrimary");
    if (primary) primary.onchange = () => {
      document.querySelectorAll("#sheet .site-options input").forEach((i) => { i.closest("label").hidden = i.value === primary.value; });
      $("#fSitesNote").textContent = siteNote(primary.value);
    };
  }

  async function copySetup(siteId) {
    const target = (cache.sites || []).find((s) => s.id === siteId);
    const from = (cache.sites || []).filter((s) => s.setUp);
    openSheet(teamForm(`Set up the ${target.name}`, html`
      <p>Copies another site's checks, fridges and freezers and closed days into the ${target.name}'s diary Setup. Its diary starts today; managers can change anything in Setup afterwards.</p>
      <div class="field"><label for="fFrom">Copy from</label><select id="fFrom">${from.map((s) => html`<option value="${s.id}">${s.name}</option>`)}</select></div>`, "Copy setup"),
    async (act, form) => {
      if (act !== "submit") return;
      const owner = S.me, visit = seq;
      try {
        await api("POST", `/api/admin/sites/${siteId}/copy-setup`, { from: form.querySelector("#fFrom").value });
        if (S.me !== owner) return;
        if (ownsAdminForm(form)) closeSheet();
        toast(`The ${target.name} is set up`);
        if (seq === visit) reload();
      } catch (e) { if (S.me === owner) reportAdminFormError(form, e); }
    });
  }

  async function patchUser(id, body, done) {
    try { const r = await api("PATCH", `/api/admin/users/${id}`, body); if (done) done(r); reload(); refreshBadge(); }
    catch (e) { toast(e.message); }
  }

  function overviewShortcut(name, id) {
    if (name === "overview-roast") return { section: "insights", roastPlan: true };
    if (name !== "overview-wholesale") return;
    if (id === "staff-handovers") return { section: "royal-mail", view: "collection", requestedOnly: true };
    if (id === "pending-applications") return { section: "customers", options: { pending: true } };
    const options = { queue: id, resetStatus: true };
    if (id === "invoices" || id === "invoice-review") return { paymentHubRoute: hubRoute("invoices", {queue: id === "invoice-review" ? "review" : "overdue"}) };
    return { section: "orders", options };
  }
  const pendingNotificationTests = new Set();
  async function runNotificationTest(key, trigger, send) {
    if (pendingNotificationTests.has(key)) return;
    pendingNotificationTests.add(key);
    if (trigger) trigger.disabled = true;
    try { toast(await send()); }
    catch (error) { toast(error.message); }
    finally {
      pendingNotificationTests.delete(key);
      if (trigger?.isConnected) trigger.disabled = false;
    }
  }

  async function act(name, id, el) {
    if (name === "admin-account") return accountMenu({currentTarget:el});
    if (name.startsWith("admin-")) return dashboardAction(name, el);
    if (name === "find-page") { findPage(el); return; }
    if (name === "people-clear-search" && S.page === "people") {
      clearTimeout(searchT);
      S.q = "";
      S.open = null;
      S.local = true;
      const search = $("#q");
      if (search) { search.value = ""; search.focus(); }
      await reload();
      return;
    }
    if (name === "overview-approvals") {
      $("#ov-reviews")?.scrollIntoView({ block: "start" });
      $("#ov-review-title")?.focus({ preventScroll: true });
      return;
    }
    if (name === "overview-site") { overviewUI?.site(id); return; }
    const shortcut = overviewShortcut(name, id);
    if (shortcut) {
      if (shortcut.paymentHubRoute) return goPaymentHub(shortcut.paymentHubRoute);
      saveRoute();
      await show("wholesale", { wholesaleRoute: shortcut, focusContent: true });
      return;
    }
    if (name === "settings-edit-person" && S.page === "settings" && settingsTopic === "access" && settingsUI.person(id)) {
      saveRoute();
      S.open = id; S.filter = "all"; S.q = ""; S.local = false;
      if (await show("people", {focusContent:true}) && S.page === "people" && S.open === id && person(id)) editPerson(person(id));
      return;
    }
    if (name === "settings-retry") {
      await show("settings", {settingsSection:settingsTopic, site:settingsSite, focusContent:true, fromHistory:true});
      return;
    }
    if (name.startsWith("ps-")) {
      if (peopleUI && S.me?.role === "admin" && peopleSection(S.page) && el?.isConnected) {
        try { await peopleUI.action(name, id, el); }
        catch (error) { if (S.me) toast(error.message); }
      }
      return;
    }
    if (name.startsWith("rh-")) {
      if (S.me?.role !== "admin" || S.page !== "roasting" || !roasting || !el?.isConnected) return;
      try { await roasting.action(name, id, el); }
      catch (error) { if (S.me && S.page === "roasting") toast(error.message); }
      return;
    }
    if (name.startsWith("sick-")) { await sickness?.act(name, id); return; }
    if (name === "consumer-tab" && id === "collection") { await goSettings("collection"); return; }
    if (name === "wh-tab" && (id === "invoices" || id === "tabs")) return goPaymentHub(hubRoute(id === "invoices" ? undefined : id));
    if (name === "wh-tab" && id === "bike-courier") { await goSettings("bike-courier"); return; }
    if (name === "wh-royal-mail-view" && (id === "settings" || id === "checks")) { await goSettings(id === "checks" ? "carrier-checks" : "royal-mail"); return; }
    const settingActions = {"wh-invoice-quickbooks":"quickbooks","wh-invoice-settings":"invoices","wh-announcement":"announcement","wh-order-emails":"order-alerts","wh-ins-batch":"roasting"};
    if (settingActions[name] && (S.page !== "settings" || settingsTopic !== settingActions[name])) {
      await goSettings(settingActions[name], name); return;
    }
    if (name.startsWith("consumer-")) { await consumer?.act(name, id, el); return; }
    if (name === "wh-sidebar-toggle") {
      wholesaleExpanded = !wholesaleExpanded;
      renderNav();
      if (wholesaleExpanded) {
        const owner = S.me, visit = seq;
        try {
          if (!wholesale && !await loadSection("wholesale", () => S.me === owner && visit === seq && wholesaleExpanded)) return;
          if (!wholesale) unavailable("wholesale");
          SC.reveal($("#wholesaleSubnav"), { offset: -4 });
        } catch (error) {
          if (owner === S.me && visit === seq) { wholesaleExpanded = false; renderNav(); toast(error.message); }
        }
      }
      return;
    }
    if (name === "wh-sections") { wholesale?.openNavigation(el, (id) => act("wh-tab", id, el)); return; }
    if (name === "wh-queue") {
      const path = [...workPaths].find(([,key])=>key===id)?.[0];
      if (!path) return;
      saveRoute();
      await show("wholesale",{wholesaleRoute:{section:"orders",view:path}});
      $(`[data-act="wh-queue"][data-id="${id}"]`)?.focus({preventScroll:true});
      return;
    }
    if (name === "wh-royal-mail-view") {
      saveRoute();
      if (S.page === "settings" || wholesale?.currentSection() !== "royal-mail" || wholesale?.selectShippingView(id)) {
        await show("wholesale", {wholesaleRoute:{section:"royal-mail", view:id}});
        let activeControl = '#main [data-act="wh-royal-mail-view"][aria-current="page"]';
        if (id === "tracking") activeControl = "#wTrackingBack";
        $(activeControl)?.focus({ preventScroll: true });
      }
      return;
    }
    if (name === "wh-tab" || name === "wh-pending") {
      if (name === "wh-tab" && S.page === "wholesale" && id === wholesale?.currentSection() && !(id==="customers" && wholesale?.customerToolsActive?.())) return;
      const fromPicker = el?.closest("#wSectionsHost,.more-grid") || document.activeElement?.id === "wSection";
      saveRoute();
      const section = name === "wh-pending" ? "customers" : id;
      wholesaleExpanded = true;
      await show("wholesale", { wholesaleRoute: { section, options: { pending: name === "wh-pending" } }, focusContent: S.page === "overview" });
      if (fromPicker && S.page === "wholesale" && wholesale?.currentSection() === section && document.activeElement === document.body) {
        (desktopNav.matches ? $(`#sideNav [data-act="wh-tab"][data-id="${CSS.escape(section)}"]`) : $("#wSection"))?.focus({ preventScroll: true });
      }
      return;
    }
    if (name.startsWith("wh-")) {
      try {
        const controller = S.page === "payment-hub" ? trade : wholesale;
        await controller?.act(name, id, el);
      } catch (error) { toast(error.message); }
      return;
    }
    const p = S.page === "settings" && ["access","notifications"].includes(settingsTopic) ? settingsUI.person(id) : person(id);
    switch (name) {
      case "go": saveRoute(); show(id); return;
      case "skip-content": $("#main").focus(); return;
      case "reload-admin": location.reload(); return;
      case "retry-page": await retryPage?.(); $("#main").focus({ preventScroll: true }); return;
      case "overview-shortcuts": overviewUI.editShortcuts(el); return;
      case "overview-refresh":
        if ($("#main").getAttribute("aria-busy") === "true") return;
        el.setAttribute("aria-disabled", "true");
        $("#ov-refresh-error").textContent = "";
        if (await reload()) toast("Overview updated");
        el.removeAttribute("aria-disabled");
        return;
      case "rel-timing":
        if ($("#main").getAttribute("aria-busy") === "true") return;
        SC.tabTimings(id === "start");
        await reload();
        return;
      case "rel-refresh":
        if ($("#main").getAttribute("aria-busy") === "true") return;
        el.setAttribute("aria-disabled", "true");
        $("#rel-error").textContent = "";
        if (await reload()) toast("Checks updated");
        el.removeAttribute("aria-disabled");
        return;
      case "rel-tab": {
        const tab = [...document.querySelectorAll(".rel-tabs button")].find(button => button.dataset.id === id);
        if (!tab) return;
        for (const button of tab.parentElement.children) button.setAttribute("aria-pressed", String(button === tab));
        for (const panel of document.querySelectorAll(".rel-pane")) panel.hidden = panel.id !== tab.getAttribute("aria-controls");
        if (el.hasAttribute("data-jobs")) {
          const job = $("#rel-services .rel-block:last-child h2");
          job.tabIndex = -1;
          job.focus({preventScroll:true});
          job.scrollIntoView({block:"center"});
        } else tab.focus();
        return;
      }
      case "system-health-refresh":
        if ($("#main").getAttribute("aria-busy") === "true") return;
        el.setAttribute("aria-disabled", "true");
        $("#systemHealthRefreshError").textContent = "";
        if (await reload()) toast("System health updated");
        el.removeAttribute("aria-disabled");
        return;
      case "rel-error":
      case "errors":
      case "system-health-errors":
        saveRoute();
        Object.assign(S, { feed: "errors", fq: name === "rel-error" ? id : "", activityFrom: "", activityTo: "" });
        await show("activity", {focusContent: true});
        return;
      case "dismiss":
        try { await api("POST", "/api/admin/overview/dismiss", { key: id }); reload(); }
        catch (e) { toast(e.message); }
        return;
      case "summary": if (p) editSummary(p); return;
      case "weeklytest":
        return runNotificationTest(name, el, async () => {
          const { to } = await api("POST", "/api/admin/email/weekly-test", {});
          return "This week's summary sent to " + to;
        });
      case "testemail":
        return runNotificationTest(name, el, async () => {
          const { to } = await api("POST", "/api/admin/email/test", {});
          return "Test email sent to " + to;
        });
      case "activity-clear":
        S.activityFrom = S.activityTo = "";
        $("#activityFrom").focus({ preventScroll: true });
        await reload();
        return;
      case "activity-open": {
        const row = el.closest(".activity-event");
        if (!row) return;
        const report = activityReportText(row);
        openSheet(activityDetail(row.dataset, true), (act, button) => {
          if (act === "copyerr") return copyActivityReport(button.dataset.id, report);
        }, el);
        return;
      }
      case "activity-view":
        selectActivity(el);
        return;
      case "copyerr": {
        const row = el.closest(".activity-event") || $(`.activity-event[data-code="${CSS.escape(id)}"]`);
        await copyActivityReport(id, activityReportText(row));
        return;
      }
      case "person-back": {
        const id = S.open;
        S.open = null; S.local = true;
        updatePeopleRoute(null);
        if (!await reload() || S.page !== "people" || S.open) return;
        const row = $(`[data-person="${CSS.escape(id || "")}"]`);
        row?.scrollIntoView({ block: "nearest" });
        row?.focus({ preventScroll: true });
        SC.reveal($(".people-directory"), { offset: 4 });
        return;
      }
      case "add": addPerson(); return;
      case "edit": if (p) editPerson(p); return;
      case "order-access": if(p)editOrderAccess(p, el);return;
      case "avail": if (p) editAvailability(p, el); return;
      case "profile": if (p) editProfile(p, el); return;
      case "copy": copySetup(id); return;
      case "slacktest": {
        const [site, slot] = String(id).split(":");
        return runNotificationTest(`slacktest:${id}`, el, async () => {
          const { closed } = await api("POST", `/api/admin/sites/${site}/slack-test`, { slot });
          return closed ? "Test sent to Slack: no reminder is due when the site is closed or not set up." : `Test ${slot === "morning" ? "morning" : "end-of-day"} message sent to Slack`;
        });
      }
      case "unlock": patchUser(id, { unlock: true }, () => toast("Unlocked")); return;
      case "password": {
        const who = p || { name: "this person" };
        if (!(await confirmSheet({ title: `Give ${who.name} a temporary password?`, text: "Their current password and quick PIN stop working, and they're signed out everywhere. They choose a new password when they sign in.", confirm: "Create password" }))) return;
        patchUser(id, { password: "generate" }, (r) => showPassword(r.user.name, r.user.username, r.password));
        return;
      }
      case "signout":
        if (!(await confirmSheet({ title: `Sign ${p.name} out everywhere?`, text: "They'll need to sign in again on every device.", confirm: "Sign out everywhere" }))) return;
        patchUser(id, { signOut: true }, () => toast(`${p.name} is signed out everywhere`));
        return;
      case "off":
        if (!(await confirmSheet({ title: `Switch off ${p.name}'s account?`, text: "They can't sign in until it's switched back on. Their records stay as they are.", confirm: "Switch off", danger: true }))) return;
        patchUser(id, { active: false }, () => toast(`${p.name}'s account is switched off`));
        return;
      case "on": patchUser(id, { active: true }, () => toast(`${p.name}'s account is back on`)); return;
      case "resetpins":
        if (!(await confirmSheet({ title: "Reset everyone's quick PIN?", text: "Quick switching stops working for everyone until they sign in with their password and set a new PIN.", confirm: "Reset all PINs", danger: true }))) return;
        try { const r = await api("POST", "/api/admin/security/reset-pins"); toast(`${plural(r.reset, "quick PIN")} reset`); reload(); } catch (e) { toast(e.message); }
        return;
      case "signoutall":
        if (!(await confirmSheet({ title: "Sign everyone out?", text: "Every session on every device ends, including yours. Everyone signs in again with their password.", confirm: "Sign everyone out", danger: true }))) return;
        try { await api("POST", "/api/admin/security/sign-out-all"); location.replace("/signin"); } catch (e) { toast(e.message); }
        return;
      case "backup":
        el.disabled = true;
        try {
          const { backup } = await api("POST", "/api/admin/backups");
          if (typeof backup?.id !== "string" || !backup.id.trim()) throw new Error("Couldn’t confirm the backup. Check the list before trying again.");
          toast("Backup made");
          reload();
        } catch (e) { toast(e.message); el.disabled = false; }
        return;
      case "hours": {
        const mode = S.hoursMode === "week" ? "week" : "month";
        const period = $(mode === "week" ? "#hoursWeek" : "#hoursMonth")?.value;
        if (period) return goPaymentHub(hubRoute("reconciliation", {tool:"payroll",mode,period}));
        return;
      }
      case "reload-payroll": return reload();
      case "hours-mode": {
        S.hoursMode = id === "week" ? "week" : "month";
        document.querySelectorAll('[data-act="hours-mode"]').forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.id === S.hoursMode)));
        $("#hoursMonthPick").hidden = S.hoursMode !== "month"; $("#hoursWeekPick").hidden = S.hoursMode !== "week";
        $("#hoursHint").textContent = S.hoursMode === "month" ? "Review and sign off hours and paid leave for a calendar month" : "Review and sign off hours and paid leave for a week";
        return;
      }
      case "shifts": {
        const a = $("#shFrom").value, b = $("#shTo").value;
        if (!a || !b || b < a) { toast("Choose a start date before the end date."); return; }
        location.href = `/api/admin/export/shifts.csv?from=${encodeURIComponent(a)}&to=${encodeURIComponent(b)}`;
        return;
      }
      case "logout":
        await signOut();
        return;
    }
  }

  function accountMenu(event) {
    if (!S.me) return;
    const opener = event.currentTarget;
    openSheet(html`<header class="account-sheet-header"><h2 id="sheetTitle">${S.me.name}</h2><button class="btn soft" type="button" data-sheet="close" aria-label="Close account menu">${svg("x")}</button></header>
      <div class="menu">
        <a href="${S.links.diary}">${svg("cal")}Kitchen Diary</a>
        <a href="${S.links.rota}">${svg("clock")}Staff rota</a>
        <button type="button" data-sheet="personalise">${svg("star")}Personalise dashboard</button>
        <button type="button" data-sheet="settings">${svg("tune")}Settings</button>
        <button type="button" data-sheet="account-settings">${svg("key")}Account &amp; sign-in</button>
        <button type="button" data-sheet="parts">${svg("grid")}Shared parts</button>
        <button type="button" class="danger" data-sheet="logout">${svg("out")}Sign out</button>
      </div>`, a => {
        if (a === "logout") return act("logout");
        closeSheet();
        if (a === "personalise") editDashboard(opener);
        else if (a === "settings" || a === "account-settings") goSettings(a === "settings" ? "" : "account");
        else if (a === "parts") { saveRoute(); void show("parts", { focusContent: true }); }
      }, opener);
  }

  /* ---------- events ---------- */
  // A press can start the transfer before activation. Focus restoration and hover do no work.
  function preloadControl(event) {
    if (!S.me || event.defaultPrevented || document.hidden || navigator.onLine === false ||
        navigator.connection?.saveData || /2g$/.test(navigator.connection?.effectiveType) ||
        document.documentElement.hasAttribute("data-sc-session-locked") ||
        event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const control = event.target.closest('button,a[href^="#"]');
    if (!control || control.closest('[hidden],[inert],:disabled,[aria-disabled="true"]')) return;
    if (control.tagName === "A") {
      if (control.target || control.hasAttribute("download") || event.key === " ") return;
      if (/^#(?:payment-hub|settings|wholesale|crm|roasting)(?:[/?]|$)/.test(control.hash)) preloadRoute(parseRoute(control.hash));
      return;
    }
    const { go, act, id } = control.dataset;
    if (act === "wh-royal-mail-view") return preloadRoute(parseRoute("#wholesale/royal-mail/" + id));
    if (act === "wh-tab" || act === "wh-pending") return preloadRoute(parseRoute("#wholesale/" + (act === "wh-pending" ? "customers" : id)));
    if (go && go !== S.page && PAGE_LABELS.has(go)) {
      preloadRoute({ page: go, section: wholesale?.currentSection(), view: wholesale?.currentShippingView() });
    } else {
      const target = overviewShortcut(act, id);
      if (target) preloadRoute({ page: target.paymentHubRoute ? "payment-hub" : "wholesale", ...target });
    }
  }
  document.addEventListener("pointerdown", event => {
    if (event.isPrimary && event.button === 0) preloadControl(event);
  });
  document.addEventListener("keydown", event => {
    if (!event.repeat && (event.key === "Enter" || event.key === " ")) preloadControl(event);
    if (S.me && scrim.hidden && !event.repeat && !event.defaultPrevented && !event.target.closest?.("dialog[open]") &&
      (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k") {
      event.preventDefault();
      findPage(document.activeElement);
    }
  });
  document.addEventListener("submit", event => {
    if (S.page !== "payment-hub") return;
    if (event.target.matches("#iwCloseReview, [data-ph-close-export-filter]")) {
      event.preventDefault();
      void trade?.submitInvoiceClose(event.target);
      return;
    }
    if (event.target.id !== "wBillingPolicy") return;
    event.preventDefault();
    void paymentHub.saveBillingPolicy(event.target);
  });
  document.addEventListener("click", (e) => {
    if (e.target.closest("#workspaceHome") && !e.defaultPrevented && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
      e.preventDefault();
      if (S.page === "overview") {
        window.scrollTo({ top: 0, behavior: "instant" });
        $("#main").focus({ preventScroll: true });
      } else {
        saveRoute();
        show("overview", { focusContent:true });
      }
      return;
    }
    const hubLink = e.target.closest('a[href^="#payment-hub"], a[href^="#wholesale/invoices"], a[href^="#wholesale/tabs"], a[href^="#wholesale/orders?order="]');
    if (hubLink && !e.defaultPrevented && !hubLink.target && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
      const target = parseRoute(hubLink.hash);
      if (target.paymentHubRoute || target.order) {
        e.preventDefault();
        if (target.paymentHubRoute) goPaymentHub(target.paymentHubRoute);
        else {
          saveRoute();
          closeSheet();
          show("wholesale", {wholesaleRoute:{section:"orders",order:target.order},focusContent:true});
        }
        return;
      }
    }
    if (e.target.closest("#sheet")) {
      const report = e.target.closest('.admin-reports a[href^="#"]');
      if (report && !e.defaultPrevented && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) closeSheet();
      return;
    }
    const setting = e.target.closest('a[href="#settings"], a[href^="#settings/"]');
    if (setting && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
      e.preventDefault();
      if (setting.classList.contains("as-back")) {
        saveRoute();
        if (history.state?.fromSettingsIndex) history.back();
        else show("settings", {fromHistory:true, focusContent:true});
      } else {
        const {section, site} = parseRoute(setting.hash);
        goSettings(section || "", undefined, {settingsSearch:setting.dataset.settingsSearch, site});
      }
      return;
    }
    const g = e.target.closest("[data-go]");
    if (g) {
      e.preventDefault();
      const hubRoot = g.dataset.go === "schedule" && S.scheduleRoute ||
        g.dataset.go === "consumer" && location.hash.startsWith("#consumer/orders") || g.closest("#tabBar") && (g.dataset.go === "crm" && location.hash !== "#crm/customers" ||
        g.dataset.go === "wholesale" && location.hash !== "#wholesale/orders/all");
      if (!hubRoot && g.dataset.go === S.page && g.closest("#tabBar,#sideNav,#adminMenu")) {
        if (S.page === "crm" && g.closest("#sideNav")) {
          customersExpanded = !customersExpanded;
          renderNav();
          return;
        }
        if (S.page === "settings" && settingsTopic) { goSettings(""); return; }
        if (S.page === "wholesale" && wholesale && !wholesaleExpanded && g.closest("#sideNav")) {
          wholesaleExpanded = true; renderNav(); SC.reveal($("#wholesaleSubnav"), { offset: -4 });
        } else {
          window.scrollTo({ top: 0, behavior: "instant" });
        }
        return;
      }
      saveRoute();
      const primary = g.closest("#tabBar,.primary-hubs");
      show(g.dataset.go, { focusContent: !!g.closest("#main"),
        consumerSection: g.dataset.go === "consumer" ? "overview" : undefined,
        crm: primary && g.dataset.go === "crm" ? {section:"customers"} : undefined,
        wholesaleRoute: primary && g.dataset.go === "wholesale" ? {section:"orders",view:"all"} : undefined
      }); return;
    }
    const a = e.target.closest("[data-act]");
    if (a) { e.preventDefault(); act(a.dataset.act, a.dataset.id, a); return; }
    const pr = e.target.closest("[data-person]");
    if (pr) {
      const id = pr.dataset.person, selected = S.open === id ? null : id;
      S.open = selected;
      updatePeopleRoute(selected);
      S.local = S.page === "people";
      reload().then(rendered => {
        if (!rendered || S.page !== "people" || S.open !== selected) return;
        const profile = $(".person-workspace");
        if (profile && !splitPeople.matches) {
          profile.querySelector(".person-back")?.focus({ preventScroll: true });
          profile.scrollIntoView({ block: "start" });
        } else $(`[data-person="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
        SC.reveal(profile || $(splitPeople.matches ? ".people-start" : ".people-directory"), { offset: 4 });
      });
      return;
    }
    const f = e.target.closest("[data-filter]");
    if (f) { S.filter = f.dataset.filter; S.local = S.page === "people"; reload(); return; }
    const fd = e.target.closest("[data-feed]");
    if (fd) { S.feed = fd.dataset.feed; reload(); return; }
  });
  // Search as you type, keeping the cursor in the box.
  let searchT;
  document.addEventListener("input", (e) => {
    if (e.target.id === "rhLotQuery" && S.page === "roasting") { roasting?.filterLots(e.target.value); return; }
    if (e.target.id === "consumerSearch") { consumer?.search(e.target.value); return; }
    if (e.target.id === "sickSearch") { sickness?.search(e.target.value); return; }
    if (e.target.id === "wiSearch") { trade?.searchInvoices?.(e.target.value); return; }
    if (e.target.id === "iwAccountSearch") { trade?.searchBillingAccounts?.(e.target.value); return; }
    if (e.target.id === "wq") { wholesale?.search(e.target.value); return; }
    if (e.target.id !== "q" && e.target.id !== "fq") return;
    const id = e.target.id, page = S.page;
    if (id === "q") S.q = e.target.value; else S.fq = e.target.value;
    clearTimeout(searchT);
    searchT = setTimeout(() => { if (S.page === page) { S.local = page === "people"; reload(); } }, 200);
  });

  $("#whoBtn").addEventListener("click", accountMenu);
  let historyFrame = 0, checkingStartup = true;
  const routeChanged = event => {
    if (checkingStartup) { preloadRoute(startupRoute()); return; }
    // A fragment navigation can deliver popstate and hashchange in separate frames.
    // Its companion must not remount a planner, reset a directory or reopen an editor.
    const entry = history.state;
    if (event.type === "hashchange" && mountedRouteEntry !== undefined &&
        entry?.adminEntry === mountedRouteEntry && entry.adminRoute === location.hash) return;
    cancelAnimationFrame(historyFrame);
    historyFrame = requestAnimationFrame(() => restoreRoute().catch(error => toast(error.message)));
  };
  window.addEventListener("popstate", routeChanged);
  window.addEventListener("hashchange", routeChanged);
  document.addEventListener("change", event => {
    if (event.target.id === "consumerOrderFilter") { consumer?.filterOrders(event.target.value); return; }
    if (["iwAccount", "iwClosePeriod", "iwBatchPeriod"].includes(event.target.id)) {
      trade?.invoicingChange?.(event.target).catch(error => toast(error.message));
      return;
    }
    if (event.target.id === "wOrderStatus") act("wh-status-select", event.target.value, event.target);
    if (event.target.id === "wDeliveryMethod") act("wh-method", event.target.value, event.target);
    if (event.target.id === "wDispatchScope") act("wh-dispatch-scope", event.target.value, event.target);
    if (["activityFrom", "activityTo"].includes(event.target.id)) {
      const from = $("#activityFrom")?.value, to = $("#activityTo")?.value;
      S.activityFrom = from || ""; S.activityTo = to || ""; reload();
    }
  });
  let routeTimer;
  window.addEventListener("scroll", event => {
    if (event.target !== document && !event.target?.matches?.("[data-people-pane]")) return;
    clearTimeout(routeTimer);
    routeTimer = setTimeout(() => { if (S.me && routeHash() === location.hash) saveRoute(); }, 100);
  }, { passive: true, capture: true });
  const navigationControls = '#adminMenu,#tabBar [data-go],#sideNav [data-go],#sideNav [data-act^="wh-"],#wSection,#wSectionsHost [data-act="wh-pending"]';
  let focusedNavigation = null;
  document.addEventListener("focusin", (event) => { focusedNavigation = event.target.closest(navigationControls); });
  desktopNav.addEventListener("change", () => {
    if ($(".app").classList.contains("sidebar-hidden")) setSidebar(true);
    if (!S.me) return;
    const active = document.activeElement;
    // Some browsers move focus to the body when the breakpoint hides the focused control.
    const previous = active === document.body && focusedNavigation?.isConnected ? focusedNavigation : active?.closest(navigationControls);
    const sectionPickerOpen = !scrim.hidden && !!sheet.querySelector(".w-section-list");
    if (sectionPickerOpen) closeSheet();
    if (desktopNav.matches && (previous?.dataset.act || sectionPickerOpen) && S.page === "wholesale") wholesaleExpanded = true;
    renderNav(); // The open page and other sheet drafts stay in place.
    if (!scrim.hidden || (!sectionPickerOpen && !previous)) return;
    let target;
    if (previous?.dataset.go) {
      const id = previous.dataset.go === "more" && desktopNav.matches ? S.page : previous.dataset.go;
      const selector = desktopNav.matches ? "#sideNav" : "#tabBar";
      const tab = desktopNav.matches || TABS.some(([key]) => key === id) ? id : "more";
      target = tab === "more" ? (desktopNav.matches ? $("#workspaceHome") : $("#adminMenu")) : $(`${selector} [data-go="${CSS.escape(tab)}"]`);
    } else {
      const id = previous?.dataset.id || wholesale?.currentSection();
      const selector = previous?.dataset.act === "wh-pending" ? '#sideNav [data-act="wh-pending"]' :
        `#sideNav [data-act="wh-tab"][data-id="${CSS.escape(id)}"]`;
      target = desktopNav.matches ? $(selector) : $("#wSection");
    }
    (target?.getClientRects().length ? target : $("#main")).focus({ preventScroll: true });
  });

  /* ---------- several admins (or devices) at once ----------
     Every 15 seconds while the page is in view, ask whether accounts, the rota or the diary changed elsewhere and,
     if so, redraw the page once any open review or edits are finished. */
  const typing = () => document.activeElement && /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName);
  function watchAdminChanges() {
    SC.watchChanges(15000, (c) => S.scheduleRoute ? c.rota : `${c.accounts}.${c.rota}.${S.page === "overview" || S.page === "activity" ? c.docs : ""}`,
      () => !!S.me && (!S.scheduleRoute || plannerState?.canRefresh()) && !["consumer", "crm", "settings", "system-health", "reliability", "parts"].includes(S.page) &&
        (S.page !== "wholesale" || wholesale?.canAutoRefresh?.() !== false) &&
        $("#scrim").hidden && !$("#iwRecovery, dialog[open]") &&
        // These full-page editors own their drafts across focus changes. They verify
        // versions at save time and refresh their own data on success.
        !$("#main #wBillingPolicy, #main .ph-email-import-form") &&
        // Sign-off refreshes the review and focuses its download. Defer the live echo until focus leaves.
        !$('#paymentHubPayroll [aria-busy="true"], #paymentHubPayroll .payroll-signoff:focus-within') &&
        !typing() && $("#main").getAttribute("aria-busy") !== "true", () => {
        if (S.scheduleRoute) return plannerState?.refresh();
        if (S.page !== "overview") { refreshSick(); refreshExtra(); refreshAttention(); } // Overview already refreshes these badges.
        return reload();
      });
  }
  // Deadlines and the UK date can change without a write. Never refresh over an open editor.
  setInterval(() => {
    if (S.me && !S.scheduleRoute && ["overview","schedule"].includes(S.page) && !document.hidden && $("#scrim").hidden && !typing() && $("#main").getAttribute("aria-busy") !== "true") reload();
  }, 60000);

  // Safari can bring the page back from memory after the session has ended: check, and go to sign-in if so.
  SC.recheckOnPageshow(() => goSignIn(location.pathname), { quietResume: true });

  /* ---------- start ---------- */
  (async () => {
    try {
      const verifiedSession = SC.startSession({ clear: () => {
        checkingStartup = false;
        seq++; pageRequest?.abort(); crmDispose?.(); crmDispose = undefined; customerSidebar = undefined; closeConsumerTool(); settingsUI?.clear(); settingsTopic = ""; paymentHubRoute = undefined; sickness?.clear(); wholesale?.clear(); trade?.clear(); paymentHub?.clear(); pendingAccounts = undefined; consumer?.clear(); routeSnapshots.clear(); window.AdminCrm?.clearDirectoryReturn(); searchBack.clear(); settingsSite = S.peopleRouteId = ""; clearTimeout(routeTimer);
        paymentHubSyncDispose?.();
        paymentHubSyncDispose = undefined;
        leaveRoasting();
        plannerState?.dispose(); plannerState = undefined;
        peopleUI = undefined;
        resetDashboard();
        cache = {}; retryPage = undefined; S.me = null; S.open = null; S.q = ""; S.fq = ""; S.activityFrom = S.activityTo = ""; S.locked = 0; wholesaleExpanded = false;
        $("#workspaceContext").hidden = true;
        closeSheet(); for (const id of ["#main", "#sheet", "#sideNav", "#tabBar", "#whoName", "#whoInit"]) $(id)?.replaceChildren();
      } });
      // Warm the selected public files while the fresh identity proof is pending.
      preloadRoute(startupRoute());
      const me = await verifiedSession;
      checkingStartup = false;
      if (!me) return;
      if (me.user.role !== "admin") { location.replace(me.links?.diary || "/"); return; }
      const generation = seq;
      const links = me.links || await api("GET", "/api/rota/links").catch(() => null);
      if (generation !== seq) return;
      S.me = me.user;
      if (links) S.links = links;
      S.staffOrdersUrl = new URL("/orders", new URL(S.links.diary, location.href)).href;
      $("#sideDiary").href = S.links.diary; $("#sideRota").href = S.links.rota;
      const sideOrders = $("#sideOrders");
      if (sideOrders) sideOrders.href = S.staffOrdersUrl;
      $("#adminMenu").title = `Signed in as ${S.me.name}`;
      setAppearance(dashboardPreferences().theme);
      $("#whoInit").textContent = ini(S.me.name); $("#whoName").textContent = S.me.name;
      watchAdminChanges();
      const route = startupRoute();
      const wholesaleRoute = route.page === "wholesale" ? { section: route.section || "orders", view: route.view || "queue", order:route.order } : undefined;
      history.scrollRestoration = "manual";
      const shown = await show(route.page, { fromHistory: true, initial: true, scheduleRoute:route.scheduleRoute, peopleRecord:route.peopleRecord, roastRecord:route.roastRecord, site:route.site, settingsSection: route.page === "settings" ? route.section : undefined, quickbooksReview: route.quickbooksReview, wholesaleRoute, paymentHubRoute:route.paymentHubRoute, consumerSection: route.page === "consumer" ? route.section : undefined, consumerOrder: route.consumerOrder, crm: route.page === "crm" ? crmRoute(route) : undefined });
      if (S.me && (!shown || !["overview", "security"].includes(S.page))) refreshBadge();
    } catch (e) {
      checkingStartup = false;
      window.SCAdminStartupFailed?.(e.message);
      if (!window.SCAdminStartupFailed) {
        put($("#main"), html`<div class="group glass" role="alert"><p>${e.message}</p><button class="btn" type="button" id="reloadAdmin">Reload Admin</button></div>`);
        $("#reloadAdmin").addEventListener("click", () => location.reload());
      }
    }
  })();
  window.SCAdminStarted = true;
})();
