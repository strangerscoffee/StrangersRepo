// The staff rota (rota.staffstrangerscoffee.com): who works where and when across the four sites.
// Admins plan and publish each week; everyone sees their own shifts, picks up open shifts and
// says when they can work. Talks to /api/rota/* (src/rota.ts) and /api/auth/* with fetch, like admin.js.
// Shares the diary's look: /app.css, /theme.css, /ui.css, plus rota.css.
(() => {
  "use strict";

  /* ---------- small helpers ---------- */

  // Shared with the diary and the admin section (public/shared/core.js): the page, dates in Europe/London, the session.
  const { $, el, svgi, initials, makeToast, dOf, addDays, dow, monday, londonToday, londonNow, goSignIn, signOut } = SC;
  const inAdmin = location.pathname === "/admin/rota-planner" && window.parent !== window;
  const workspaceTarget = inAdmin ? "_top" : null;
  if (inAdmin) {
    // Admin supplies the navigation and account controls. Keep the rota's own editors and page actions.
    document.documentElement.classList.add("admin-rota");
    document.querySelectorAll("[data-staff-skip], #appbar, #sidebar, .staff-workspaces-dock, #tabbar, #peopleSheet, #acctMenu")
      .forEach(node => node.remove());
  }

  function syncAdminTheme() {
    const root = document.documentElement, admin = window.parent.document.documentElement;
    const sync = () => {
      if (admin.dataset.theme) root.dataset.theme = admin.dataset.theme;
      else root.removeAttribute("data-theme");
      // Use the active Admin palette without applying its shell layout to the planner.
      const palette = window.parent.getComputedStyle(admin);
      for (const name of ["bg", "surface", "sunk", "line", "fg", "muted", "accent", "accent-ink", "admin-primary", "tint",
        "ok", "ok-bg", "warn", "warn-bg", "bad", "bad-bg", "workspace-selected", "workspace-highlight"]) {
        root.style.setProperty("--" + name, palette.getPropertyValue("--" + name));
      }
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(admin, { attributes: true, attributeFilter: ["data-theme"] });
    window.addEventListener("pagehide", event => { if (!event.persisted) observer.disconnect(); });
  }
  const ICON = {
    week: '<rect x="4" y="5" width="16" height="15" rx="3"/><path d="M4 10h16M9 3v4M15 3v4M8 14h.01M12 14h.01M16 14h.01M8 17h.01M12 17h.01"/>',
    mine: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c0-3.9 3.1-6.5 7-6.5s7 2.6 7 6.5"/>',
    profile: '<rect x="5" y="3" width="14" height="18" rx="3"/><circle cx="12" cy="9" r="2.5"/><path d="M8.5 17a3.5 3.5 0 017 0"/>',
    swap: '<path d="M7 7h11l-3-3M17 17H6l3 3"/>',
    avail: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
    requests: '<path d="M5 5h14v10H9l-4 4z"/><path d="M9 9h6M9 12h4"/>',
    more: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
    hours: '<path d="M5 20V10M10 20V4M15 20v-7M20 20v-4"/>',
    setup: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2"/>',
    diary: '<rect x="5" y="3" width="14" height="18" rx="2.5"/><path d="M9 8h6M9 12h6M9 16h4"/>',
    staff: '<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3.5 2.7-6 6-6s6 2.5 6 6M16 11a3 3 0 100-6M21 20c0-3-1.8-5.2-4.5-5.8"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 7l3 3"/>',
    shield: '<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/><path d="M9 12l2 2 4-4"/>',
    out: '<path d="M14 4h4a2 2 0 012 2v12a2 2 0 01-2 2h-4M10 16l-4-4 4-4M6 12h10"/>',
    chevR: '<path d="M9 6l6 6-6 6"/>', chevL: '<path d="M15 6l-6 6 6 6"/>', plus: '<path d="M12 5v14M5 12h14"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>', warn: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
    cal: '<rect x="4" y="5" width="16" height="15" rx="3"/><path d="M4 10h16M9 3v4M15 3v4M12 13v4M10 15h4"/>',
    send: '<path d="M4 12l16-8-6 16-2.5-6.5z"/><path d="M11.5 13.5L20 4"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2"/>',
    plane: '<path d="M3 13l18-7-7 18-2-8z"/>',
    sick: '<path d="M14 14.76V5a2 2 0 0 0-4 0v9.76a4 4 0 1 0 4 0z"/><path d="M12 9v7"/>',
    hand: '<path d="M8 13V6a1.5 1.5 0 013 0v5M11 11V4.5a1.5 1.5 0 013 0V11M14 11V6a1.5 1.5 0 013 0v7a6 6 0 01-6 6h-1a6 6 0 01-5-3l-2-3a1.5 1.5 0 012.5-1.6L8 13"/>',
  };
  const ROLE = { admin: "Admin", manager: "Manager", staff: "Staff" };
  const SITE_TONE = { roastery: "blue", cafe: "green", asg: "orange", factory: "purple", office: "teal" };
  const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
  const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

  // Dates are YYYY-MM-DD (SC.addDays, SC.monday: arithmetic in UTC so daylight saving never shifts a day).
  const fmt = (s, o) => dOf(s).toLocaleDateString("en-GB", { timeZone: "UTC", ...o });
  const short = (s) => fmt(s, { weekday: "short", day: "numeric" }); // "Mon 9"
  const shortM = (s) => fmt(s, { weekday: "short", day: "numeric", month: "short" }); // "Mon 9 Nov"
  const longD = (s) => fmt(s, { weekday: "long", day: "numeric", month: "short" }); // "Thursday 12 Nov"
  const weekLabel = (w) => "Week of " + fmt(w, { day: "numeric", month: "long" });
  const mins = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const r2 = (n) => Math.round(n * 100) / 100;
  // The API rounds each shift to hundredths of an hour, which preserves its original whole minutes.
  const shiftMinutes = (s) => Math.round(s.hours * 60);
  const sumShiftMinutes = (shifts) => shifts.reduce((total, shift) => total + shiftMinutes(shift), 0);
  const hrs = (n) => `${r2(n)}`;
  const first = (n) => String(n || "").split(" ")[0];
  const jobWord = (j) => (j === "opens" ? "Opens" : j === "closes" ? "Closes" : "");
  // A shift as worked: amended on the day, otherwise as planned.
  const effS = (s) => s.actualStart || s.start;
  const effE = (s) => s.actualEnd || s.end;
  const span = (s) => `${effS(s)}–${effE(s)}`;
  // Why a shift's hours were amended on the day, from its note: the sickness form writes "Off sick (self-certified)" or
  // "Went home sick at …"; the amend form writes one of AMEND_REASONS or the reason typed under Other.
  const amendWhy = (s) => {
    if (!s.userId || !s.adjusted) return null;
    const n = String(s.adjustNote || "").trim();
    if (/^off sick/i.test(n)) return { key: "sick", small: "Off sick", text: "Off sick" };
    if (/^went home sick/i.test(n)) return { key: "sick", small: "Home sick", text: n.replace(/\s*\(self-certified\)/i, "") };
    if (/^(late|came in late)\b/i.test(n)) return { key: "late", small: "Late", text: "Late" };
    if (/^extra hours:/i.test(n)) return { key: "amended", small: "Extra hours", text: n };
    return { key: "amended", small: "Amended", text: n ? `Amended: ${n}` : "Amended" };
  };
  // A shift nobody worked (off sick): show the planned times struck through, not "08:00–08:00".
  const notWorked = (s) => s.adjusted && effS(s) === effE(s);
  const shownSpan = (s) => (notWorked(s) ? `${s.start}–${s.end}` : span(s));
  // Contracted hours as a range: "16–24", "20", "up to 24", "at least 16" (hours a week).
  const contractLabel = (p) => {
    const a = p.contractMin, b = p.contractMax;
    if (a != null && b != null) return a === b ? hrs(b) : `${hrs(a)}–${hrs(b)}`;
    if (b != null) return `up to ${hrs(b)}`;
    if (a != null) return `at least ${hrs(a)}`;
    return "";
  };
  // A site's hours on day i of the week (its own hours for that weekday, if it has them).
  const hoursOn = (site, i) => site.hours?.[i] || { opensAt: site.opensAt, closesAt: site.closesAt };
  const plural = (n, a, b) => `${n} ${n === 1 ? a : b || a + "s"}`;
  const when = (ms) => {
    if (!ms) return "";
    const m = Math.round((Date.now() - ms) / 60000);
    if (m < 1) return "just now";
    if (m < 60) return `${m} min ago`;
    if (m < 24 * 60) return `${Math.round(m / 60)} h ago`;
    return new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Europe/London" });
  };
  // The Admin viewport already excludes its sidebar.
  const wide = matchMedia(inAdmin ? "(min-width:740px)" : "(min-width:1024px)");

  const toast = makeToast(2600);

  /* ---------- talking to the Worker ---------- */

  const R = {
    auth: null, links: { rota: "/rota/", diary: "/" }, approvers: [], tab: "", week: monday(londonToday()), leaveMonth: "",
    view: (() => { try { return localStorage.getItem("rota.view") || "site"; } catch (e) { return "site"; } })(),
    pday: dow(londonToday()), weekData: null, everyone: false, offline: false, badge: 0, savingShiftMove: false,
  };
  // Employee planning and private records are for admins; site operations are a separate capability.
  const isAdmin = () => R.auth?.user.role === "admin";
  const mgr = isAdmin;
  const siteManager = () => isAdmin() || R.auth?.user.role === "manager";

  let adminWeek, adminDay;
  function notifyAdmin(type, updates) {
    if (!inAdmin) return;
    adminWeek = R.week;
    adminDay = location.hash === "#week" ? addDays(R.week, R.pday) : undefined;
    window.frameElement?.dispatchEvent(new CustomEvent(type, { detail: { hash: location.hash, week: R.week, day: adminDay, updates } }));
  }
  let invalidated = false;
  function signedOut() {
    if (!inAdmin) return goSignIn();
    if (invalidated) return;
    invalidated = true;
    notifyAdmin("admin-rota-invalid");
  }

  function setOffline(v) {
    if (R.offline === v) return;
    R.offline = v;
    document.body.classList.toggle("offline", v);
    const c = $("#conn");
    c.hidden = !v; c.textContent = "Offline · showing what was last loaded";
    if (!v) toast("Back online.");
  }
  async function api(method, url, body, { optionalDependency = false } = {}) {
    let res;
    try {
      res = await fetch(url, { method, redirect: "manual", headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
    } catch (e) {
      if (!optionalDependency) setOffline(true);
      throw Object.assign(new Error("Couldn't reach the rota. Check your connection."), { code: "unavailable" });
    }
    if (res.status === 401) { signedOut(); throw new Error("Signed out."); }
    if (res.status >= 502 && res.status <= 504 && !optionalDependency) { setOffline(true); throw Object.assign(new Error("The rota didn't respond. Try again."), { code: "unavailable" }); }
    if (!optionalDependency) setOffline(false);
    const data = await SC.apiBody(res, method);
    if (!res.ok) throw Object.assign(new Error(data.message || "Something went wrong."), data, { code: data.code, status: res.status });
    return data;
  }
  const get = (u) => api("GET", u);
  async function readRotaProfile() {
    const user = R.auth?.user;
    const profile = await get("/api/rota/me");
    if (!user || R.auth?.user !== user || profile.user?.id !== user.id || profile.user.role !== user.role) {
      throw new Error("The signed-in account changed. Reload to continue.");
    }
    return profile;
  }
  async function act(fn, okMsg) {
    try { const r = await fn(); if (okMsg) toast(typeof okMsg === "function" ? okMsg(r) : okMsg); return r; }
    catch (e) { toast(e.message || "Something went wrong."); return null; }
  }

  /* ---------- navigation ---------- */

  // mgr: employee administration (admins only). site: business site settings. parent: its back link.
  const PAGES = {
    week: { t: "Rota", nav: "Week", ic: "week", mgr: true },
    day: { t: "Day", ic: "week", mgr: true, parent: "week" },
    mine: { t: "My shifts", ic: "mine" },
    leave: { t: "Holidays", ic: "plane" },
    sick: { t: "Report sickness", ic: "sick", parent: "mine" },
    extra: { t: "Claim extra hours", ic: "hours", parent: "mine" },
    "leave-admin": {t: "Holiday management", ic:"plane", mgr:true, parent:"leave"},
    swaps: { t: "Open shifts", nav: "Open shifts", ic: "swap" },
    avail: { t: "When I can work", ic: "avail" },
    profile: { t: "My profile", ic: "profile", parent: "more" },
    requests: { t: "Requests", ic: "requests", mgr: true },
    more: { t: "More", ic: "more", site: true },
    hours: { t: "Hours", ic: "hours", mgr: true, parent: "more" },
    settings: { t: "Rota settings", ic: "setup", site: true, parent: "more" },
  };
  const TABS = () => (mgr() ? ["week", "mine", "leave", "requests", "more"] : siteManager() ? ["mine", "leave", "swaps", "avail", "more"] : ["mine", "leave", "swaps", "avail", "profile"]);
  const allowed = (p, role = R.auth?.user.role) => PAGES[p] && (!PAGES[p].mgr || role === "admin") && (!PAGES[p].site || role === "admin" || role === "manager");
  const effectivePage = (p, role) => allowed(p, role) ? p : role === "admin" ? "week" : "mine";
  const tabOf = (p) => (TABS().includes(p) ? p : PAGES[p]?.parent && TABS().includes(PAGES[p].parent) ? PAGES[p].parent : mgr() ? "more" : p);

  function parseHash() {
    const [p, ...rest] = location.hash.replace(/^#/, "").split("/");
    return { page: p, args: rest };
  }
  function go(hash) { if (location.hash === "#" + hash) render(); else location.hash = hash; }
  function replaceRoute(hash) {
    history.replaceState(null, "", "#" + hash);
    // Replacing a consumed shortcut does not produce a hashchange event.
    notifyAdmin("admin-rota-route");
  }

  function rememberFocus(root) {
    const before = document.activeElement;
    const key = before?.dataset.rotaFocus;
    if (!key || !root.contains(before)) return () => {};
    const period = before.closest(".period-nav");
    const review = before.classList.contains("request-review");
    return () => {
      if (document.activeElement !== document.body) return;
      const same = root.querySelector(`[data-rota-focus="${CSS.escape(key)}"]:not(:disabled)`);
      const fallback = period ? root.querySelector(".period-nav .iconbtn:not(:disabled)")
        : review ? root.querySelector(".request-review:not(:disabled)") || $("#pageTitle") : null;
      (same || fallback)?.focus({ preventScroll: true });
    };
  }

  // Week updates and the requests poll often leave every navigation control unchanged.
  let navState;
  function renderNav() {
    if (inAdmin) return;
    const cur = R.tab;
    const state = [cur, R.auth?.user.role, R.badge].join("|");
    if (navState === state && $("#snav").childElementCount && $("#tabbar").childElementCount) return;
    navState = state;
    const restore = rememberFocus(document.body);
    const sn = $("#snav"); sn.replaceChildren();
    const link = (id, label, ic, badge) => el("a", { href: "#" + id, "data-rota-focus": "side:" + id, class: cur === id || tabOf(cur) === id && !TABS().includes(cur) && PAGES[cur]?.parent === id ? "on" : "", "aria-current": cur === id ? "page" : null },
      svgi(ICON[ic]), el("span", { text: label }), badge ? el("span", { class: "n pill bad", text: String(badge) }) : null);
    if (mgr()) {
      sn.append(link("week", "Week", "week"), link("mine", "My shifts", "mine"), link("leave", "Holidays", "plane"), link("requests", "Requests", "requests", R.badge),
        link("swaps", "Open shifts", "swap"), link("avail", "When I can work", "avail"),
        link("sick", "Report sickness", "sick"), link("extra", "Extra hours", "hours"), link("profile", "My profile", "profile"),
        el("div", { class: "h", text: "Manage" }), link("leave-admin", "Holiday management", "plane"), link("hours", "Hours", "hours"), link("settings", "Rota settings", "setup"));
    } else {
      sn.append(link("mine", "My shifts", "mine"), link("leave", "Holidays", "plane"), link("swaps", "Open shifts", "swap"), link("avail", "When I can work", "avail"), link("sick", "Report sickness", "sick"), link("extra", "Extra hours", "hours"), link("profile", "My profile", "profile"));
      if (siteManager()) sn.append(el("div", { class: "h", text: "Manage" }), link("settings", "Site rota settings", "setup"));
    }
    const tb = $("#tabbar"); tb.replaceChildren();
    const label = { week: "Week", mine: "My shifts", leave:"Holidays", swaps: "Open shifts", avail: "When I work", requests: "Requests", more: "More", profile: "Profile" };
    for (const t of TABS()) {
      const on = tabOf(cur) === t;
      const count = t === "requests" ? R.badge : 0;
      tb.append(el("button", { type: "button", class: "tab" + (on ? " on" : ""), "data-rota-focus": "tab:" + t, "aria-current": on ? "page" : null,
        "aria-label": count ? `Requests, ${plural(count, "request")} to review` : null, onclick: () => go(t) },
        svgi(ICON[PAGES[t].ic]), el("span", { text: label[t] }), count ? el("span", { class: "n", "aria-hidden": "true", text: count > 99 ? "99+" : String(count) }) : null));
    }
    const selected = tb.querySelector("[aria-current=page]");
    if (selected && tb.clientWidth) {
      const bounds = tb.getBoundingClientRect(), tab = selected.getBoundingClientRect();
      if (tab.left < bounds.left) tb.scrollLeft -= bounds.left - tab.left;
      else if (tab.right > bounds.right) tb.scrollLeft += tab.right - bounds.right;
    }
    restore();
  }

  // Each page sets its own heading; one that finishes loading after someone has moved on leaves it alone.
  function setHead(page, title, sub, { back, actions, actionsKey } = {}) {
    if (page !== R.tab) return;
    $("#pageTitle").textContent = title;
    $("#pageSub").textContent = sub || "";
    const b = $("#backBtn");
    b.hidden = !back;
    if (back) { b.replaceChildren(svgi(ICON.chevL), back[0]); b.onclick = () => go(back[1]); }
    const controls = $("#pageAction");
    if (!actionsKey || controls.dataset.actionsKey !== actionsKey || !controls.firstChild) {
      controls.replaceChildren(...(actions || []));
      controls.dataset.actionsKey = actionsKey || "";
    }
    document.title = "Strangers Coffee - Rota"; // the same tab name on every page
  }

  let badgeRequest = 0;
  function updateBadge(r) {
    R.badge = r.timeOff.length + (r.extraHours || []).length + r.requests.filter((q) => (q.kind === "claim" && q.status === "open") || (q.kind === "cover" && q.status === "accepted")).length;
    renderNav();
  }
  async function refreshBadge() {
    // The Requests view is already reading the same queue. Its result owns both
    // the badge and the review list, including when an older badge read arrives late.
    if (inAdmin || !mgr() || R.tab === "requests") return;
    const owner = R.auth, request = ++badgeRequest;
    try {
      const r = await get("/api/rota/requests");
      if (R.auth === owner && request === badgeRequest) updateBadge(r);
    } catch (e) { /* offline: keep the last count */ }
  }

  const pendingDayAmendment = row => row.getAttribute("aria-busy") === "true" || Boolean(row.querySelector("[data-dirty]"));

  function replaceDayKeepingAmendments(box, content) {
    const panel = box.querySelector(":scope > [data-day-amendments]");
    const index = content.findIndex(node => node.hasAttribute("data-day-amendments"));
    if (!panel || index < 0) return false;
    const list = panel.querySelector(".list");
    const rows = [...list.children];
    const fresh = [...content[index].querySelector(".list").children];
    const assignees = new Map(fresh.map(row => [row.dataset.amendShift, row.dataset.amendPerson]));
    const retained = new Map(rows.filter(row => pendingDayAmendment(row) && assignees.get(row.dataset.amendShift) === row.dataset.amendPerson)
      .map(row => [row.dataset.amendShift, row]));
    if (!retained.size) return false;

    // Keep draft rows connected to retain focus, active slider gestures and their original save versions.
    for (const row of rows) if (!retained.has(row.dataset.amendShift)) row.remove();
    let anchor = list.firstElementChild;
    for (const row of fresh) {
      const existing = retained.get(row.dataset.amendShift);
      if (existing) anchor = existing.nextElementSibling;
      else list.insertBefore(row, anchor);
    }
    content.splice(index, 1);
    for (const child of [...box.children]) if (child !== panel) child.remove();
    panel.before(...content.slice(0, index));
    panel.after(...content.slice(index));
    return true;
  }

  // A profile save also broadcasts a rota change. Keep the live form mounted
  // while it is in use, including when focus moves from a field to Save.
  let profileSaveSeq = 0;
  const profileInUse = () => !!$("#page .profile-form:focus-within, #page .profile-form [data-dirty]");
  let renderSeq = 0, renderKey = "", refreshOnClose = false, renderedDayOwner;
  async function render({ animate = false, preserveOverlay = false, loadedWeek } = {}) {
    const owner = R.auth;
    if (!owner) return;
    refreshOnClose = false;
    let { page, args } = parseHash();
    page = effectivePage(page, R.auth.user.role);
    const restore = page === R.tab ? rememberFocus($("#main")) : () => {};
    if (page !== R.tab) {
      if (R.tab) window.scrollTo({ top: 0 });
      if (!inAdmin) SCStaffNavigation.save("rota", R.auth?.user.id, TABS().includes(page) ? page : PAGES[page].parent || page);
    }
    R.tab = page;
    renderNav();
    if (!preserveOverlay) closeSheets();
    const requestLeave = page === "leave" && location.hash === "#leave/request";
    document.body.dataset.page = page;
    const seq = ++renderSeq;
    const leaveContext = requestLeave && sheetContext();
    const box = $("#page"), key = page + JSON.stringify(args) + (page === "day" ? "" : R.week), changed = key !== renderKey;
    // Only page-independent actions with an explicit key can keep focus through a refresh.
    // Always remove the previous route's controls before loading another page.
    const controls = $("#pageAction");
    if (changed || !controls.dataset.actionsKey) controls.replaceChildren();
    $("#backBtn").hidden = true;
    // A background read may finish after an edit or a newer save, even if
    // the user has left the form by then. Discard only that stale refresh.
    const atRead = profileSaveSeq;
    const keepProfile = () => page === "profile" && !changed && (profileSaveSeq !== atRead || profileInUse());
    const preserveDayAmendments = page === "day" && !changed && renderedDayOwner === owner;
    renderKey = key;
    if (changed) {
      $("#pageTitle").textContent = PAGES[page].t; $("#pageSub").textContent = "";
      box.replaceChildren(SC.skeleton({ kind: ["week", "leave"].includes(page) ? "calendar" : "list", label: "Loading " + PAGES[page].t + "…" }));
    }
    box.setAttribute("aria-busy", "true");
    try {
      let afterMount;
      const out = await PAGE_RENDER[page](args, () => seq === renderSeq, page === "week" ? loadedWeek : undefined,
        handler => { afterMount = handler; });
      if (seq !== renderSeq || R.auth !== owner || keepProfile()) return;
      const content = [out].flat().filter(Boolean);
      if (!preserveDayAmendments || !replaceDayKeepingAmendments(box, content)) box.replaceChildren(...content);
      renderedDayOwner = page === "day" ? owner : undefined;
      if (changed || animate) SC.reveal(box);
      restore();
      afterMount?.();
      // The date switcher and moves across weeks can update the planner without changing the hash.
      if (adminWeek && (adminWeek !== R.week || location.hash === "#week" && adminDay !== addDays(R.week, R.pday))) notifyAdmin("admin-rota-route");
      // The shortcut uses the same loaded, permission-checked request button as Holidays.
      if (requestLeave && leaveContext() && location.hash === "#leave/request" && !activeOverlay) {
        replaceRoute("leave");
        const trigger = $('#pageAction [data-rota-focus="request-leave"]');
        if (trigger && !trigger.disabled && !R.offline) trigger.click();
      }
    } catch (e) {
      if (seq !== renderSeq || R.auth !== owner || keepProfile()) return;
      if (controls.dataset.actionsKey) controls.replaceChildren();
      if (preserveDayAmendments && [...box.querySelectorAll("[data-day-amendments] [data-amend-shift]")].some(pendingDayAmendment)) {
        toast(e.message || "Couldn't refresh this day.");
        return;
      }
      box.replaceChildren(el("div", { class: "empty load-error", role: "alert" },
        el("p", { text: e.message || "Couldn't load this page." }), btn("Try again", () => render(), "btn ghost sm", { "data-w": null })));
    } finally { if (seq === renderSeq) box.setAttribute("aria-busy", "false"); }
  }
  let shiftPointer = null;
  // A sheet can still be loading from its button. The sickness form and its
  // confirmation stay in place until the person chooses to leave them.
  const busy = () => R.tab === "sick" || R.tab === "extra" || (R.tab === "profile" && profileInUse()) || !!$('#page[aria-busy="true"], #main button[data-busy], #main button:active') ||
    shiftPointer !== null || R.savingShiftMove || !!$("#page .shift-dragging") || !$("#sheet").hidden || ($("#peopleSheet") && !$("#peopleSheet").hidden) || ($("#acctMenu") && !$("#acctMenu").hidden) ||
    (document.activeElement && document.activeElement.closest?.("#page") && /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName)) || !!$("#page [data-dirty]");
  // An admin can pick up a card while a live read is in flight. Keep this board
  // until the gesture and its review finish, then reread the latest week.
  let refreshRequest = 0;
  async function refreshPage({ quiet = false } = {}) {
    const request = ++refreshRequest, seq = renderSeq, week = R.week, owner = R.auth;
    if (R.tab !== "week" || R.weekData?.week !== week) return render();
    const current = () => request === refreshRequest && seq === renderSeq && R.tab === "week" && R.week === week && R.auth === owner;
    let data;
    try { data = await readWeek(week); }
    catch {
      if (!quiet && current() && !busy() && !R.offline) toast("Couldn't refresh the rota. Showing the last loaded week.");
      return;
    }
    if (!current()) return;
    if (!busy()) return render({ preserveOverlay: true, loadedWeek: data });
    const retry = () => {
      if (!current()) return;
      if (busy()) setTimeout(retry, 1000);
      else refreshPage({ quiet });
    };
    setTimeout(retry, 1000);
  }
  const rerender = () => render();

  /* ---------- shared pieces ---------- */

  const sitePill = (id, name) => el("span", { class: "spill " + (SITE_TONE[id] || ""), text: name || id });
  // Each person's colour (a hue from the API, fixed per person), remembered by id and by name from the last week loaded.
  const HUE = { id: {}, name: {} };
  const rememberHues = (people) => { for (const p of people || []) if (p.hue != null) { HUE.id[p.id] = p.hue; HUE.name[p.name] = p.hue; } };
  const hueStyle = (h) => (h == null ? null : `--h:${h}`);
  const avatar = (name, cls = "") => {
    const h = HUE.name[name];
    return el("span", { class: "avatar sm " + cls + (h != null ? " pc" : ""), style: hueStyle(h), text: initials(name), "aria-hidden": "true" });
  };
  // A button whose action is still running is disabled, so a double tap can't do it twice.
  const btn = (label, onclick, cls = "btn", extra = {}) => el("button", { type: "button", class: cls, "data-w": "", ...extra, onclick: onclick && (async (e) => {
    const b = e.currentTarget;
    if (b.dataset.busy) return;
    const r = onclick(e);
    if (!r || typeof r.then !== "function") return;
    b.dataset.busy = "1"; b.disabled = true;
    try { await r; } finally { delete b.dataset.busy; if (b.isConnected) b.disabled = false; }
  }) }, label);
  const ghost = (label, onclick, extra) => btn(label, onclick, "btn ghost", extra);
  const label = (t) => el("div", { class: "label", text: t });
  const empty = (t) => el("div", { class: "empty", text: t });

  /** A button that asks once more before acting (the diary's two-tap delete). */
  function twoTap(text, confirmText, fn, cls = "btn ghost danger") {
    const b = btn(text, async () => {
      if (!b.dataset.armed) { b.dataset.armed = "1"; b.textContent = confirmText; setTimeout(() => { if (b.isConnected) { delete b.dataset.armed; b.textContent = text; } }, 4000); return; }
      b.disabled = true; await fn(); b.disabled = false;
    }, cls);
    return b;
  }

  function seg(options, value, onchange, aria) {
    const box = el("div", { class: "seg rseg", role: "group", "aria-label": aria, "data-sc-slider": "rota-" + aria.toLowerCase().replaceAll(" ", "-") });
    for (const [v, t] of options) box.append(el("button", { type: "button", "aria-pressed": String(v === value), "data-rota-focus": `${aria}:${v}`, onclick: () => onchange(v) }, t));
    return box;
  }

  function dayStrip(days, idx, onpick, marks = []) {
    const box = el("div", { class: "days glass", role: "group", "aria-label": "Day" });
    days.forEach((d, i) => box.append(el("button", {
      type: "button", class: "wday" + (i === idx ? " today" : "") + (marks[i] ? " " + marks[i] : ""), "aria-pressed": String(i === idx),
      "data-rota-focus": "day:" + d,
      "aria-label": shortM(d) + (marks[i] === "bad" ? ", has problems" : marks[i] === "part" ? ", has warnings" : ""), onclick: () => onpick(i),
    }, fmt(d, { weekday: "short" }) + " ", el("b", { text: fmt(d, { day: "numeric" }) }), el("span", { class: "d", "aria-hidden": "true" }))));
    return box;
  }

  /** "Mon–Fri", "Every day", "Mon, Wed". */
  function openDays(open) {
    const n = open.filter(Boolean).length;
    if (!n) return "Closed all week";
    if (n === 7) return "Every day";
    const idx = open.map((o, i) => (o ? i : -1)).filter((i) => i >= 0);
    const ab = (i) => fmt(addDays("2026-11-09", i), { weekday: "short" });
    if (idx[idx.length - 1] - idx[0] === idx.length - 1) return `${ab(idx[0])}–${ab(idx[idx.length - 1])}`;
    return idx.map(ab).join(", ");
  }

  function downloadText(name, type, text) {
    const a = el("a", { href: URL.createObjectURL(new Blob([text], { type })), download: name });
    document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  /** An .ics file for one shift, in UK time. */
  function calendarFile(s) {
    const t = (day, hm) => day.replace(/-/g, "") + "T" + hm.replace(":", "") + "00";
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const esc = (v) => String(v).replace(/[\\;,]/g, (c) => "\\" + c).replace(/\n/g, "\\n");
    const lines = [
      "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Strangers Coffee//Rota//EN", "CALSCALE:GREGORIAN",
      "BEGIN:VTIMEZONE", "TZID:Europe/London",
      "BEGIN:DAYLIGHT", "TZOFFSETFROM:+0000", "TZOFFSETTO:+0100", "TZNAME:BST", "DTSTART:19700329T010000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "END:DAYLIGHT",
      "BEGIN:STANDARD", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0000", "TZNAME:GMT", "DTSTART:19701025T020000", "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD",
      "END:VTIMEZONE",
      "BEGIN:VEVENT", `UID:rota-${s.id}@strangerscoffee`, `DTSTAMP:${stamp}`,
      `DTSTART;TZID=Europe/London:${t(s.day, s.start)}`, `DTEND;TZID=Europe/London:${t(s.day, s.end)}`,
      `SUMMARY:${esc(`Strangers Coffee ${s.siteName}${s.job ? " · " + jobWord(s.job).toLowerCase() : ""}`)}`,
      s.note ? `DESCRIPTION:${esc(s.note)}` : null, "END:VEVENT", "END:VCALENDAR",
    ].filter(Boolean);
    downloadText(`shift-${s.day}-${s.site}.ics`, "text/calendar", lines.join("\r\n") + "\r\n");
  }

  const approverText = () => (R.approvers.length === 1 ? first(R.approvers[0]) : "An admin");

  /* ---------- sheets and the account menu ---------- */

  let activeOverlay = null, overlayTrigger = null, previousInert = [], overlayRevision = 0;
  function sheetContext() {
    const renderAtStart = renderSeq, overlayAtStart = overlayRevision;
    return () => renderAtStart === renderSeq && overlayAtStart === overlayRevision;
  }
  const overlayBackground = inAdmin ? ["#main"] : ["#main", "#appbar", "#sidebar", ".staff-workspaces-dock"];
  function fitShiftEditor() {
    if (!activeOverlay || (!inAdmin && !activeOverlay.querySelector(".shift-editor"))) return;
    // Only the outer visual viewport shrinks when the on-screen keyboard opens over an iframe.
    const viewport = inAdmin ? window.parent.visualViewport : window.visualViewport;
    if (!viewport) return;
    const frame = inAdmin && window.frameElement?.getBoundingClientRect();
    const bottom = Math.max(0, (frame ? frame.bottom : innerHeight) - viewport.height - viewport.offsetTop);
    const height = frame ? frame.height - bottom - Math.max(0, viewport.offsetTop - frame.top) : viewport.height;
    activeOverlay.style.setProperty("--shift-viewport-height", height + "px");
    activeOverlay.style.setProperty("--shift-keyboard-inset", bottom + "px");
    const field = document.activeElement;
    const scroller = field?.closest(".shift-fields");
    if (scroller && activeOverlay.contains(scroller)) {
      // Keep the focused input above the action bar when the keyboard reduces the visible field area.
      const bounds = scroller.getBoundingClientRect(), box = field.getBoundingClientRect();
      if (box.bottom > bounds.bottom - 4) scroller.scrollTop += box.bottom - bounds.bottom + 4;
      else if (box.top < bounds.top + 4) scroller.scrollTop -= bounds.top + 4 - box.top;
    }
  }
  function showOverlay(overlay, trigger = document.activeElement) {
    overlayRevision++;
    if (!activeOverlay) {
      overlayTrigger = trigger;
      previousInert = overlayBackground.map(selector => {
        const node = $(selector), inert = node.inert;
        node.inert = true;
        return [node, inert];
      });
    } else if (activeOverlay !== overlay) {
      activeOverlay.inert = true;
      activeOverlay.hidden = true;
    }
    activeOverlay = overlay;
    $("#sheetVeil").hidden = false;
    overlay.inert = false;
    overlay.hidden = false;
    fitShiftEditor();
    overlay.scrollTop = 0;
    (overlay.matches("[role=menu]") ? overlay.querySelector("[role=menuitem]") : overlay)?.focus({ preventScroll: true });
  }

  function refreshAfterSheet() {
    if (activeOverlay) refreshOnClose = true;
    else render();
  }

  function closeSheets() {
    if (!activeOverlay) return;
    overlayRevision++;
    activeOverlay.inert = true;
    activeOverlay.hidden = true;
    activeOverlay = null;
    $("#sheetVeil").hidden = true;
    for (const [node, inert] of previousInert) node.inert = inert;
    previousInert = [];
    if (overlayTrigger?.getAttribute("aria-haspopup") === "menu") overlayTrigger.setAttribute("aria-expanded", "false");
    const trigger = overlayTrigger?.matches("button:not(:disabled),a[href],input,select,textarea,[tabindex]") && overlayTrigger.getClientRects().length ? overlayTrigger : $("#pageTitle");
    trigger.focus({ preventScroll: true });
    overlayTrigger = null;
    if (refreshOnClose) {
      const seq = renderSeq;
      // A caller may already be about to render or open a replacement sheet.
      queueMicrotask(() => {
        if (refreshOnClose && seq === renderSeq) refreshAfterSheet();
      });
    }
  }

  function handleOverlayKeys(event) {
    if (!activeOverlay || event.defaultPrevented) return;
    if (event.key === "Escape") { event.preventDefault(); closeSheets(); return; }
    const menu = activeOverlay.matches("[role=menu]");
    if (menu && event.key === "Tab") { closeSheets(); return; }
    if (event.key !== "Tab" && (!menu || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key))) return;
    const selector = menu ? "[role=menuitem]" : "button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),summary,[tabindex]";
    const items = [...activeOverlay.querySelectorAll(selector)].filter(item => item.tabIndex >= 0 && item.getClientRects().length && getComputedStyle(item).visibility === "visible");
    const index = items.indexOf(document.activeElement), last = items.length - 1;
    if (event.key === "Tab" && index >= 0 && (event.shiftKey ? index > 0 : index < last)) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? last
      : event.key === "ArrowUp" || event.shiftKey ? (index > 0 ? index - 1 : last)
        : (index < last ? index + 1 : 0);
    (items[next] || activeOverlay).focus();
  }

  function openSheet(title, body, { left, right, trigger } = {}) {
    const s = $("#sheet");
    s.replaceChildren(el("div", { class: "grab", "aria-hidden": "true" }),
      el("div", { class: "shead" }, left || el("button", { type: "button", class: "linkbtn", onclick: closeSheets }, "Close"),
        el("h2", { id: "sheetTitle", text: title }), right || el("span")), body);
    if (activeOverlay === s) SC.reveal(s.querySelector(".shead"));
    showOverlay(s, trigger);
    return s;
  }
  const cancelLink = () => el("button", { type: "button", class: "linkbtn", onclick: closeSheets }, "Cancel");

  function accountItems() {
    const a = R.auth || {};
    return [
      ...(a.quickSwitch ? [["Switch person", "staff", openPeopleSheet]] : []),
      ...(a.user?.role !== "admin" ? [[a.user?.quickPin ? "Change quick PIN" : "Set a quick PIN", "key", setQuickPin]] : []),
      ["Change password", "key", () => { location.href = "/signin#change"; }],
      ["Passkeys", "key", () => {
        const target = new URL("/signin", new URL(R.links.diary, location.origin));
        target.searchParams.set("next", location.href);
        target.hash = "passkeys";
        location.href = target.href;
      }],
      ...(isAdmin() ? [["Admin", "setup", () => { location.href = R.links.admin || "/admin"; }]] : []),
      ["Sign out", "out", signOut, true],
    ];
  }
  async function authPost(route, body, signal) {
    let r;
    try { r = await fetch("/api/auth/" + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal }); }
    catch (e) { return { ok: false, message: "Couldn't reach the rota. Check your connection." }; }
    const j = await r.json().catch(() => ({}));
    return r.ok && !signal.aborted ? { ok: true, ...j } : { ok: false, message: j.message || "Something went wrong." };
  }
  function setQuickPin() {
    PinPad.open({ title: "Choose a quick PIN", sub: "4 digits, to switch to yourself on shared devices", onPin: async (firstPin) => {
      setTimeout(() => PinPad.open({ title: "Enter it again", sub: "To check it", onPin: async (again, signal) => {
        if (again !== firstPin) return "Those didn't match. Start again by choosing a PIN.";
        const r = await authPost("pin", { pin: firstPin }, signal); if (!r.ok || signal.aborted) return r.message;
        if (R.auth?.user) R.auth.user.quickPin = true;
        toast("Quick PIN set. Use Switch person on a shared device."); return null;
      } }), 250);
      return null;
    } });
  }
  async function openPeopleSheet() {
    const box = $("#peopleList"), overlay = $("#peopleSheet"), note = $("#peopleNote");
    const loading = SC.skeleton({label:"Loading people…"});
    box.replaceChildren(loading);
    note.replaceChildren("Not listed? ", el("a", { href: "#", onclick: (e) => { e.preventDefault(); signOut(); } }, "Sign in with your password"), ".");
    if (activeOverlay !== overlay) showOverlay(overlay);
    const current = () => activeOverlay === overlay && box.contains(loading) && R.auth;
    let people;
    try {
      const response = await fetch("/api/auth/people");
      if (!response.ok) throw new Error();
      ({ people } = await response.json());
      if (!Array.isArray(people)) throw new Error();
    } catch {
      if (current()) box.replaceChildren(el("p", { class: "empty", role: "status", text: "Couldn't load people." }),
        el("button", { class: "btn ghost", type: "button", onclick: () => { overlay.focus({ preventScroll: true }); openPeopleSheet(); } }, "Try again"));
      return;
    }
    if (!current()) return;
    const me = R.auth.user.name;
    box.replaceChildren(...people.map((p) => el("button", { class: "lrow" + (p.name === me ? " on" : ""), type: "button", onclick: () => {
      closeSheets(); if (p.name === me) return;
      PinPad.open({ title: `Hi ${first(p.name)}`, sub: "Enter your quick PIN", onPin: async (pin, signal) => {
        const r = await authPost("switch", { id: p.id, pin }, signal); if (!r.ok || signal.aborted) return r.message;
        location.reload(); return null;
      } });
    } }, avatar(p.name), el("span", { class: "t" }, el("b", { text: p.name }), p.name === me ? el("span", { class: "s", text: "Signed in now" }) : null))));
    if (!people.length) box.replaceChildren(empty("No one has a quick PIN yet. Each person sets one from the account menu."));
  }
  function positionAccountMenu(anchor) {
    const menu = $("#acctMenu"), bounds = anchor.getBoundingClientRect();
    menu.style.top = bounds.bottom + 8 + "px";
    menu.style.right = Math.max(12, document.documentElement.clientWidth - bounds.right) + "px";
    menu.style.maxHeight = Math.max(0, innerHeight - bounds.bottom - 20) + "px";
  }

  function openAcctMenu(anchor) {
    const m = $("#acctMenu"), u = R.auth.user;
    m.replaceChildren(el("div", { class: "who" }, el("b", { text: u.name }), el("span", { class: "s", text: ROLE[u.role] || "" })),
      ...accountItems().map(([t, ic, fn, danger]) => el("button", { class: "m" + (danger ? " danger" : ""), type: "button", role: "menuitem", onclick: () => { closeSheets(); fn(); } }, svgi(ICON[ic]), el("span", { text: t }))));
    positionAccountMenu(anchor);
    anchor.setAttribute("aria-expanded", "true");
    showOverlay(m, anchor);
  }

  let weekRequest = 0;
  const readWeek = (week) => get("/api/rota/week?start=" + week);
  const planningWeek = (day) => /^\d{4}-\d{2}-\d{2}$/.test(day || "") ? monday(day) : R.week;
  async function loadWeek(week, force, isCurrent = () => true, loaded) {
    if (!force && R.weekData && R.weekData.week === week && Date.now() - R.weekData._at < 15000) return R.weekData;
    const request = ++weekRequest;
    const d = loaded?.week === week ? loaded : await readWeek(week);
    d._at = Date.now();
    if (isCurrent() && request === weekRequest) {
      rememberHues(d.people);
      if (mgr()) R.weekData = d;
    }
    return d;
  }

  const joinAnd = (xs) => (xs.length > 1 ? xs.slice(0, -1).join(", ") + " and " + xs[xs.length - 1] : xs[0] || "");

  // Hours against the contract: the bar runs to the maximum (or past it, in the overtime colour), with the
  // minimum marked.
  function hoursBar(h, p) {
    const min = p.contractMin, max = p.contractMax ?? p.contractMin;
    if (!max) return el("div", { class: "hbar", role: "img", "aria-label": `${hrs(h)} hours, no contract set` });
    const scale = Math.max(max, h);
    const inPct = (Math.min(h, max) / scale) * 100, otPct = (Math.max(0, h - max) / scale) * 100;
    const label = `${hrs(h)} hours, contract ${contractLabel(p)}${h > max ? `, ${hrs(r2(h - max))} overtime` : min != null && h < min ? `, ${hrs(r2(min - h))} short of the minimum` : ""}`;
    return el("div", { class: "hbar" + (h > max ? " over" : ""), role: "img", "aria-label": label },
      el("i", { style: `width:${inPct}%` }), otPct ? el("i", { class: "ot", style: `width:${otPct}%` }) : null,
      min != null && min < max ? el("span", { class: "min", style: `left:${(min / scale) * 100}%` }) : null);
  }

  const calendarDateFormat = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });
  const weekRange = week => calendarDateFormat.formatRange(new Date(week + "T12:00:00Z"), new Date(addDays(week, 6) + "T12:00:00Z"));
  function periodNav(unit, { label, value, select, min, max, previous, next, reset, resetLabel }) {
    const arrow = (direction, action, icon) => el("button", { type: "button", class: "iconbtn",
      "aria-label": `${direction} ${unit}`, "data-rota-focus": `${unit}:${direction}`, disabled: !action, onclick: action }, svgi(icon));
    const picker = el("input", { type: "date", value, min, max, "aria-label": `Choose a ${unit} by date`,
      "data-rota-focus": `${unit}:picker`, onchange: () => {
        if (picker.validity.valid && /^\d{4}-\d{2}-\d{2}$/.test(picker.value)) select(picker.value);
        else picker.value = value;
      } });
    const field = el("div", { "data-calendar-field": "" }, picker,
      el("span", { "data-calendar-display": "", "aria-hidden": "true" }, el("span", { text: label }), svgi(ICON.week)));
    return el("div", { class: "period-nav", role: "group", "aria-label": `${unit === "week" ? "Week" : "Month"} navigation` },
      el("div", { "data-calendar-switcher": "" }, arrow("Previous", previous, ICON.chevL), field, arrow("Next", next, ICON.chevR)),
      reset ? el("button", { type: "button", class: "btn ghost period-reset", "data-rota-focus": `${unit}:reset`, onclick: reset }, resetLabel) : null);
  }
  function weekNav(cur, set, { min, max } = {}) {
    const thisWeek = monday(londonToday());
    return [periodNav("week", {
      label: weekRange(cur), value: cur, select: day => set(monday(day)), min, max: max && addDays(max, 6),
      previous: min && cur <= min ? null : () => set(addDays(cur, -7)),
      next: max && cur >= max ? null : () => set(addDays(cur, 7)),
      reset: cur === thisWeek ? null : () => set(thisWeek), resetLabel: "This week",
    })];
  }

  /* ---------- my shifts (everyone) ---------- */

  function mineDateRange(today) {
    // Four weeks back to eight ahead, so one request (up to three months) covers it.
    const lo = addDays(monday(today), -28), hi = addDays(monday(today), 56);
    const wk = R.mineWeek >= lo && R.mineWeek <= hi ? R.mineWeek : monday(today);
    // One request covers the chosen week and the next four weeks from today.
    const from = wk < today ? wk : today, to = addDays(wk, 6) > addDays(today, 27) ? addDays(wk, 6) : addDays(today, 27);
    return { wk, lo, hi, from, to };
  }
  async function renderMine(_args, isCurrent) {
    const u = R.auth.user;
    const toggle = isAdmin() ? seg([["mine", "Mine"], ["all", "Everyone"]], R.everyone ? "all" : "mine", (value) => {
      const everyone = value === "all";
      if (everyone === !!R.everyone) return;
      R.everyone = everyone; render({ animate: true });
    }, "Whose shifts") : null;
    if (R.everyone && isAdmin()) {
      const planner = await Planner.load();
      if (!isCurrent()) return [];
      const d = await loadWeek(R.everyoneWeek || (R.everyoneWeek = monday(londonToday())), true, isCurrent);
      if (!isCurrent()) return [];
      setHead("mine", "My shifts", d.published ? "Published rota" : "Draft rota · visible to admins", {
        actions: weekNav(d.week, (week) => { R.everyoneWeek = week; render({ animate: week !== d.week }); }),
      });
      if (!d.shifts.length) return [toggle, empty(d.published ? "No shifts this week." : "This week's rota hasn't been published yet."), sicknessLink(), extraLink()];
      if (R.pday > 6) R.pday = 0;
      const body = el("div", { class: "stack" }, ...(wide.matches ? [planner.siteGrid(d, true)] : planner.phoneDay(d, true)));
      return [toggle, body, sicknessLink(), extraLink()];
    }
    const today = londonToday(), now = londonNow();
    const { wk, lo, hi, from, to } = mineDateRange(today);
    R.mineWeek = wk;
    const openings = api("GET", "/api/rota/open", undefined, { optionalDependency: true }).catch(() => null);
    const [r, me] = await Promise.all([get(`/api/rota/mine?from=${from}&to=${to}`), readRotaProfile()]);
    if (!isCurrent()) return [];
    R.approvers = me.approvers;
    const ap = approverText(), apWord = ap === "An admin" ? "an admin" : ap;
    setHead("mine", "My shifts", u.name, { actions: weekNav(wk, (week) => { R.mineWeek = week; render({ animate: week !== wk }); }, { min: lo, max: hi }) });
    const coverOf = (s) => me.requests.find((q) => q.kind === "cover" && q.fromUser === u.id && q.shift?.id === s.id && ["open", "accepted"].includes(q.status));
    const upcoming = r.shifts.filter((s) => s.day > today || (s.day === today && s.end > now));
    const days = [0, 1, 2, 3, 4, 5, 6].map((i) => addDays(wk, i));
    const weekOut = r.published.includes(wk);
    const inWeek = r.shifts.filter((s) => s.day >= wk && s.day <= days[6]);
    const holidayOn = (day) => me.timeOff.find((t) => t.status === "approved" && t.from <= day && t.to >= day);
    const pat = (day) => me.pattern?.[DAYS[dow(day)]];

    // The left column: next shift (or what to do while nothing's out), the week strip, what's coming up.
    const left = [];
    if (upcoming.length) {
      const nx = upcoming[0];
      const whenWord = nx.day === today ? "Today" : nx.day === addDays(today, 1) ? "Tomorrow" : longD(nx.day);
      const others = nx.others.filter((o) => !o.open);
      left.push(el("section", { class: "hero nextshift" },
        el("h2", { class: "kick rota-section-heading", text: `Next shift · ${whenWord}` }), el("div", { class: "big", text: span(nx) }),
        nx.adjusted ? el("div", { class: "with", text: `Amended from ${nx.start}–${nx.end}${nx.adjustNote ? ": " + nx.adjustNote : ""}` }) : null,
        nx.overtime > 0 ? el("div", { class: "with", text: `Includes ${hrs(nx.overtime)}h overtime` }) : null,
        el("div", { text: `${nx.siteName}${nx.job ? ` · you ${nx.job === "opens" ? "open" : "close"}` : ""}${nx.breakMins ? ` · ${nx.breakMins} min break` : ""}` }),
        isAdmin() ? others.length ? el("div", { class: "with", text: "With " + others.map((o) => first(o.name) + (o.start !== nx.start ? ` from ${o.start}` : "")).join(", ") }) : el("div", { class: "with", text: "On your own" }) : null,
        nx.note ? el("div", { class: "with", text: nx.note }) : null,
        el("div", { class: "row" }, btn("View shift", () => shiftActions(nx, coverOf(nx)), "btn", { "data-w": null }),
          el("button", { type: "button", class: "btn ghost", onclick: () => calendarFile(nx) }, svgi(ICON.cal), "Add to calendar"),
          // Asking for cover is switched off (an admin changes shifts); one already asked still shows.
          coverOf(nx) ? el("span", { class: "hbtn on", text: "Cover asked" }) : null)));
    } else {
      const anyAhead = r.published.some((w) => w >= monday(today));
      const last = [...r.shifts].filter((s) => s.day < today).pop();
      left.push(el("section", { class: "panel mempty" },
        el("h2", { text: anyAhead ? "No upcoming shifts" : "The rota isn't out yet" }),
        el("p", { class: "note", text: (anyAhead ? "New shifts appear here once an admin adds you to a published week." : "Your shifts appear here as soon as an admin publishes the week.") + (last ? ` Your last shift was ${shortM(last.day)} at ${last.siteName}.` : "") }),
        !inWeek.length ? el("div", { class: "msteps" },
          step("avail", "acc", "Check your availability", () => go("avail")),
          step("plane", "ok", "Request time off", event => askTimeOff(event, me.holidayManagement), { "data-rota-focus": "request-time-off" })) : null));
    }
    left.push(el("div", { class: "label mlabel" }, el("span", { text: wk === monday(today) ? "Your week" : `Week of ${fmt(wk, { day: "numeric", month: "long" })}` }),
      el("span", { text: weekOut ? plural(inWeek.length, "shift") : "not published yet" })));
    const dayCards = days.map((day) => {
      const here = inWeek.filter((s) => s.day === day);
      const hol = holidayOn(day);
      const blocks = weekOut ? here.map((s) => {
        const tone = SITE_TONE[s.site] || "";
        const gone = notWorked(s), reason = amendWhy(s), overtime = s.overtime > 0;
        return el("button", { type: "button", class: `blk shift tone-${tone}` + (overtime ? " ot" : "") + (day < today ? " past" : "") + (gone ? " gone" : ""), onclick: () => shiftActions(s, coverOf(s)),
          "data-rota-focus": "my-shift:" + s.id,
          "aria-label": `${longD(day)}: ${gone ? "planned " : ""}${shownSpan(s)} at ${s.siteName}${s.job ? ", " + jobWord(s.job).toLowerCase() : ""}${reason ? ", " + reason.small : ""}${overtime ? `, ${hrs(s.overtime)}h overtime` : ""}` },
          el("b", { class: "tm" }, gone ? s.start : effS(s), el("br"), gone ? s.end : effE(s)),
          el("span", { class: "site", text: s.siteName }), s.job ? el("span", { class: "jobw", text: jobWord(s.job) }) : null,
          reason ? el("span", { class: `shift-marker ${reason.key}`, text: reason.small }) : null,
          overtime ? el("span", { class: "shift-marker overtime", text: "Overtime" }) : null);
      }) : [];
      if (hol) {
        const kind = { annual: "Holiday", sick: "Sick leave", unpaid: "Unpaid leave", unauthorised: "Absent" }[hol.kind] || "Time off";
        blocks.push(el("div", { class: "blk hol", text: kind + (hol.fromTime ? ` ${hol.fromTime}–${hol.toTime}` : "") }));
      } else if (weekOut && !blocks.length) {
        blocks.push(el("div", { class: "blk off", text: pat(day) === "off" ? "Can't work" : "Off" }));
      }
      return el("div", { class: "mday" + (day === today ? " today" : ""), role: "listitem", "aria-current": day === today ? "date" : null },
        el("div", { class: "dh" }, fmt(day, { weekday: "short" }), el("b", { text: fmt(day, { day: "numeric" }) })), ...blocks);
    });
    const previousStrip = $("#page .mweek-scroll");
    const previousOffset = previousStrip?.dataset.week === wk ? previousStrip.scrollLeft : null;
    const strip = el("div", { class: "mweek-scroll", tabindex: 0, role: "region", "aria-label": "Your weekly shifts", "data-week": wk },
      el("div", { class: "mweek", role: "list" }, ...dayCards));
    requestAnimationFrame(() => {
      if (!strip.isConnected) return;
      const todayCard = strip.querySelector(".mday.today");
      const hiddenToday = todayCard ? todayCard.getBoundingClientRect().right + 12 - strip.getBoundingClientRect().right : 0;
      strip.scrollLeft = previousOffset ?? Math.max(0, hiddenToday);
    });
    left.push(el("div", { class: "glass mweek-panel" }, el("p", { class: "mweek-hint note", text: "Scroll to see all seven days" }), strip));
    const later = upcoming.filter((s) => s.day > days[6]).slice(0, 8);
    if (later.length) {
      left.push(label("Coming up"));
      left.push(el("div", { class: "list glass" }, ...later.map((s) => mineRow(s, coverOf(s)))));
    }

    // The right column: hours, what needs the person, their requests, when they can work.
    const right = [];
    const wkTot = (r.weeks || []).find((x) => x.week === wk);
    const h = wkTot ? wkTot.hours : r2(sumShiftMinutes(inWeek) / 60);
    const ot = wkTot?.overtime || 0;
    const range = contractLabel(r);
    right.push(label("Weekly hours"));
    right.push(el("section", { class: "panel mhours" },
      el("div", { class: "big" }, el("b", { text: `${hrs(h)}h` }), el("span", { text: !weekOut ? `nothing published yet${range ? ` · contract ${range}h` : ""}` : range ? `of ${range}h contract${ot ? ` · ${hrs(ot)}h overtime` : r.contractMin != null && h < r.contractMin ? ` · ${hrs(r2(r.contractMin - h))}h under your minimum` : ""}` : "no contract hours set" })),
      range ? hoursBar(h, r) : null,
      range ? el("div", { class: "scale" }, el("span", { text: "0" }), r.contractMin != null && r.contractMin !== r.contractMax ? el("span", { text: `${hrs(r.contractMin)}h min` }) : null, el("span", { text: `${hrs(r.contractMax ?? r.contractMin)}h max` })) : null));

    const asked = me.requests.filter((q) => q.kind === "cover" && q.status === "open" && q.fromUser !== u.id && (!q.toUser || q.toUser === u.id) && q.shift && q.shift.day >= today);
    const coverRows = asked.slice(0, 3).map((q) => el("div", { class: "lrow nrow" }, el("span", { class: "ic warn" }, svgi(ICON.hand)),
        el("span", { class: "t" }, el("b", { text: `${first(q.fromName)} asked ${q.toUser ? "you" : "anyone"} to cover` }), el("span", { class: "s", text: `${shortM(q.shift.day)} · ${q.shift.start}–${q.shift.end} · ${q.shift.siteName}` })),
        btn("Cover it", async () => { if (await act(() => api("PATCH", "/api/rota/requests/" + q.id, { action: "accept" }), `Thanks. ${ap} approves it before it's yours.`)) render(); }, "btn sm")));
    const needs = el("div", { class: "list glass", hidden: !coverRows.length }, ...coverRows);
    const seeAll = el("a", { href: "#swaps", class: "lk", text: "See all open shifts" });
    const status = el("p", { class: "note", role: "status", text: "Checking open shifts…" });
    const emptyNeeds = el("div", { class: "rota-opportunity-status" }, status);
    left.splice(1, 0, el("section", { class: "panel rota-opportunities", "aria-labelledby": "rota-opportunities-title" },
      el("div", { class: "row between" }, el("h2", { id: "rota-opportunities-title", text: "Shift opportunities" }), seeAll), needs, emptyNeeds));
    void openings.then(open => {
      if (!isCurrent()) return;
      const takeable = (Array.isArray(open?.shifts) ? open.shifts : []).filter((s) => !s.asked && !s.takenBySomeone).slice(0, 3);
      needs.append(...takeable.map((s) => el("div", { class: "lrow nrow" }, el("span", { class: "ic acc" }, svgi(ICON.swap)),
        el("span", { class: "t" }, el("b", { text: "Open shift you could take" }), el("span", { class: "s", text: `${shortM(s.day)} · ${s.start}–${s.end} · ${s.siteName}` })),
        btn("Take it", async () => { if (await act(() => api("POST", "/api/rota/requests", { kind: "claim", shiftId: s.id }), `Asked. ${ap} approves it before it's yours.`)) render(); }, "btn sm soft"))));
      const hasNeeds = needs.childElementCount > 0;
      needs.hidden = !hasNeeds;
      if (open && hasNeeds) emptyNeeds.remove();
      else status.textContent = open ? "No open shifts or cover requests for you right now." : "Couldn't check open shifts.";
    });

    const recent = Date.now() - 14 * 864e5;
    const reqs = [
      ...me.timeOff.filter((o) => o.to >= today && ["requested", "approved", "declined"].includes(o.status) && (o.status !== "declined" || (o.decidedAt || 0) > recent)).map((o) => {
        const st = { approved: ["Approved", "ok"], requested: ["Waiting", "warn"], declined: ["Declined", "bad"] }[o.status];
        const rng = o.from === o.to ? shortM(o.from) : `${fmt(o.from, { day: "numeric", month: "short" })}–${fmt(o.to, { day: "numeric", month: "short" })}`;
        return el("div", { class: "lrow nrow" }, el("span", { class: "ic " + (st[1] === "ok" ? "ok" : st[1] === "bad" ? "bad" : "warn") }, svgi(ICON.plane)),
          el("span", { class: "t" }, el("b", { text: `Time off: ${rng}` }), el("span", { class: "s", text: o.status === "requested" ? `Waiting for ${apWord}` : o.reason || (o.status === "approved" ? "Booked" : "Not approved") })),
          el("span", { class: "pill " + st[1], text: st[0] }));
      }),
      ...me.requests.filter((q) => q.fromUser === u.id && q.shift && q.shift.day >= today && (["open", "accepted"].includes(q.status) || (q.decidedAt || q.createdAt || 0) > recent && q.status !== "cancelled")).map((q) => {
        const [txt, cls] = statusText({ ...q, takerId: q.taker }, u.id);
        return el("div", { class: "lrow nrow" }, el("span", { class: "ic " + (cls === "ok" ? "ok" : cls === "bad" ? "bad" : "warn") }, svgi(ICON.swap)),
          el("span", { class: "t" }, el("b", { text: `${q.kind === "claim" ? "Pick up" : "Cover for"} ${shortM(q.shift.day)}` }), el("span", { class: "s", text: txt })),
          el("span", { class: "pill " + (cls || ""), text: q.status === "approved" ? "Approved" : q.status === "declined" ? "Declined" : "Waiting" }));
      }),
    ];
    if (reqs.length) {
      right.push(el("div", { class: "label mlabel" }, el("span", { text: "Your requests" }), el("a", { href: "#swaps", class: "lk", text: "All" })));
      right.push(el("div", { class: "list glass" }, ...reqs.slice(0, 5)));
    }

    right.push(el("div", { class: "label mlabel" }, el("span", { text: "When you can work" }), el("a", { href: "#avail", class: "lk", text: "Details" })));
    const chip = (k, i) => {
      const v = me.pattern?.[k];
      return el("div", { class: v === "off" ? "off" : "" },
        el("dt", { text: DAY_NAMES[i] }), el("dd", { text: availabilityLabel(v) }));
    };
    const sitesText = me.primarySite ? `${siteName(me.primarySite)} (primary)${(me.sites || []).length ? ", also " + joinAnd(me.sites.map(siteName)) : ""}` : (me.sites || []).length ? joinAnd(me.sites.map(siteName)) : "Any site";
    right.push(el("section", { class: "panel mavail" }, el("dl", { class: "avail" }, ...DAYS.map(chip)), el("p", { class: "note", text: `${sitesText} · set by an admin` })));

    left.push(sicknessLink(), extraLink());
    return [toggle, el("div", { class: "mgrid" }, el("div", { class: "mcol" }, ...left), el("div", { class: "mcol" }, ...right))];
  }

  const SITE_NAMES = { roastery: "Roastery", cafe: "Cafe", asg: "ASG", factory: "Factory", office: "Office" };
  const siteName = (id) => SITE_NAMES[id] || id;
  function availabilityLabel(value) {
    if (value === "off") return "Can't work";
    if (value?.from && value.to) return `${value.from}–${value.to}`;
    if (value?.from) return `From ${value.from}`;
    if (value?.to) return `Until ${value.to}`;
    return "Any time";
  }
  function step(ic, tone, title, fn, extra = {}) {
    return el("button", { type: "button", class: "mstep", onclick: fn, ...extra },
      el("span", { class: "ic " + tone }, svgi(ICON[ic])), el("span", { class: "t", text: title }), svgi(ICON.chevR));
  }
  function mineRow(s, cov) {
    const o = s.others.filter((x) => !x.open);
    return el("button", { type: "button", class: "lrow mrow", "data-rota-focus": "my-shift:" + s.id, onclick: () => shiftActions(s, cov) },
      el("span", { class: "dbadge" }, el("span", { text: fmt(s.day, { weekday: "short" }).toUpperCase() }), el("b", { text: fmt(s.day, { day: "numeric" }) })),
      el("span", { class: "t" }, el("b", { text: `${span(s)}${s.job ? " · " + jobWord(s.job) : ""}` }),
        el("span", { class: "s", text: [s.adjusted ? `Amended from ${s.start}–${s.end}` : "", isAdmin() ? o.length ? "With " + o.map((x) => first(x.name)).join(", ") : "On your own" : "", cov ? "Cover asked" : ""].filter(Boolean).join(" · ") }),
        s.overtime > 0 ? el("span", { class: "otag", text: `${hrs(s.overtime)}h overtime` }) : null),
      sitePill(s.site, s.siteName));
  }

  function shiftActions(s, cov) {
    openSheet(`${shortM(s.day)} · ${s.start}–${s.end}`, el("div", { class: "sbody" },
      el("p", { class: "note", text: `${s.siteName}${s.job ? " · " + jobWord(s.job).toLowerCase() : ""} · ${hrs(s.hours)} paid hours${s.breakMins ? ` (${s.adjusted ? s.actualBreakMins : s.breakMins} min unpaid break)` : ""}${s.overtime > 0 ? ` · ${hrs(s.overtime)}h overtime` : ""}` }),
      s.adjusted ? el("p", { class: "note", text: `Amended from ${s.start}–${s.end}${s.adjustNote ? ": " + s.adjustNote : ""}` }) : null,
      s.note ? el("p", { text: s.note }) : null,
      el("div", { class: "sfoot" }, ghost("Add to calendar", () => { calendarFile(s); closeSheets(); }),
        // Asking for cover is switched off: an admin changes who works a shift.
        cov ? btn("Cover asked", null, "btn", { disabled: true }) : null)), { left: cancelLink() });
  }

  /* ---------- open shifts (everyone) ---------- */

  const statusText = (q, u) => {
    const ap = approverText();
    if (q.status === "approved") return ["Approved", "ok"];
    if (q.status === "declined") return ["Declined", "bad"];
    if (q.status === "cancelled") return ["Cancelled", ""];
    if (q.kind === "claim") return [`Waiting for ${ap === "An admin" ? "an admin" : ap} to approve`, "warn"];
    if (q.status === "accepted") return [`${!isAdmin() ? "Cover" : q.takerId === u ? "You" : first(q.takerName)} offered · ${ap === "An admin" ? "an admin" : ap} to approve`, "warn"];
    return [q.toUser ? `Waiting for ${first(q.toName)}` : "Offered to anyone", "warn"];
  };


  async function renderSwaps(_args, isCurrent) {
    const u = R.auth.user;
    const today = londonToday();
    const [open, me, mine] = await Promise.all([get("/api/rota/open"), readRotaProfile(), get(`/api/rota/mine?from=${monday(today)}&to=${addDays(today, 41)}`)]);
    if (!isCurrent()) return [];
    R.approvers = me.approvers;
    setHead("swaps", "Open shifts", "Pickups and covers need approval before they’re added to your rota.");
    const weekMinutes = (day) => sumShiftMinutes(mine.shifts.filter((s) => monday(s.day) === monday(day)));
    // A shared staff tablet can have several people using it over the day. The
    // old device-wide list has no owner, so never apply it to another account.
    const hiddenKey = "rota.notForMe." + u.id;
    let hidden = [];
    try { const saved = JSON.parse(localStorage.getItem(hiddenKey) || "[]"); if (Array.isArray(saved)) hidden = saved; } catch (e) {}
    const saveHidden = () => { try { localStorage.setItem(hiddenKey, JSON.stringify(hidden.slice(-200))); } catch (e) {} };
    const ap = approverText();
    const out = [];

    const shifts = open.shifts.filter((s) => !hidden.includes(s.id));
    out.push(label("Open shifts you can do"));
    if (!shifts.length) out.push(el("section", { class: "panel" }, el("p", { class: "note", text: "None right now. Open shifts from published weeks appear here." })));
    for (const s of shifts) {
      const after = (weekMinutes(s.day) + shiftMinutes(s)) / 60;
      const myClaim = me.requests.find((q) => q.kind === "claim" && q.fromUser === u.id && q.shift?.id === s.id && q.status === "open");
      out.push(el("section", { class: "panel ocard" },
        el("div", { class: "row spread" }, el("b", { class: "big", text: `${short(s.day)} · ${s.start}–${s.end}` }), sitePill(s.site, s.siteName)),
        el("p", { class: "note", text: [jobWord(s.job) && (s.job === "opens" ? "Opening" : "Closing"), `${hrs(s.hours)} hours`, `you'd be on ${hrs(after)}h that week`].filter(Boolean).join(" · ") }),
        s.asked
          ? el("div", { class: "row" }, el("span", { class: "pill warn", text: `Asked · waiting for ${ap === "An admin" ? "an admin" : ap}` }), myClaim ? ghost("Cancel", async () => { if (await act(() => api("PATCH", "/api/rota/requests/" + myClaim.id, { action: "cancel" }), "Cancelled")) render(); }, { class: "btn ghost sm" }) : null)
          : s.takenBySomeone ? el("p", { class: "note", text: "Someone has already asked for this one." })
          : el("div", { class: "row two" },
            ghost("Not for me", () => {
              hidden.push(s.id);
              saveHidden();
              toast("Shift hidden", ["Undo", () => { hidden = hidden.filter((id) => id !== s.id); saveHidden(); render(); }]);
              render();
            }),
            btn("I'll take it", async () => { if (await act(() => api("POST", "/api/rota/requests", { kind: "claim", shiftId: s.id }), `Asked. ${ap} approves it before it's yours.`)) render(); }))));
    }

    const asked = me.requests.filter((q) => q.kind === "cover" && q.status === "open" && q.fromUser !== u.id && (!q.toUser || q.toUser === u.id) && q.shift && q.shift.day >= today);
    if (asked.length) out.push(label("Cover requests for you"));
    for (const q of asked) {
      const s = q.shift;
      const clash = mine.shifts.some((m) => m.day === s.day && mins(m.start) < mins(s.end) && mins(s.start) < mins(m.end));
      out.push(el("section", { class: "panel ocard" },
        el("div", { class: "row" }, avatar(q.fromName), el("span", { class: "t" }, el("b", { text: `${first(q.fromName)} asks ${q.toUser ? "you" : "anyone"} to cover` }), el("span", { class: "s", text: "Sent " + when(q.createdAt) }))),
        q.message ? el("blockquote", { class: "quote", text: `“${q.message}”` }) : null,
        el("div", { class: "row spread" }, el("b", { text: `${short(s.day)} · ${s.start}–${s.end}${s.job ? " · " + jobWord(s.job) : ""}` }), sitePill(s.site, s.siteName)),
        el("p", { class: "note", text: clash ? "You already have a shift then." : `You're free · you'd be on ${hrs((weekMinutes(s.day) + shiftMinutes(s)) / 60)}h that week` }),
        el("div", { class: "row " + (q.toUser === u.id ? "two" : "one") },
          q.toUser === u.id ? ghost("Decline", async () => { if (await act(() => api("PATCH", "/api/rota/requests/" + q.id, { action: "decline" }), "Declined")) render(); }) : null,
          btn("Cover it", async () => { if (await act(() => api("PATCH", "/api/rota/requests/" + q.id, { action: "accept" }), `Thanks. ${ap} approves it before it's yours.`)) render(); }, "btn", { disabled: clash }))));
    }

    const own = me.requests.filter((q) => (q.fromUser === u.id || (q.taker === u.id && q.kind === "cover")) && q.shift);
    out.push(label("Your requests"));
    if (!own.length) out.push(el("section", { class: "panel" }, el("p", { class: "note", text: "Nothing yet. Shifts you ask to pick up show here." })));
    else out.push(el("div", { class: "list glass" }, ...own.map((q) => {
      const s = q.shift;
      const [txt, cls] = statusText({ ...q, takerId: q.taker }, u.id);
      const what = q.kind === "claim" ? "You asked to pick this up" : !isAdmin() ? "Your cover request" : q.fromUser === u.id ? (q.toUser ? `Asked ${first(q.toName)} to cover` : `Offered to anyone at ${s.siteName}`) : `You offered to cover ${first(q.fromName)}'s shift`;
      return el("div", { class: "lrow own-shift-request" }, el("span", { class: "t" }, el("b", { text: `${short(s.day)} · ${s.start}–${s.end}` }), el("span", { class: "s", text: what }),
        el("span", { class: "stat " + cls }, el("span", { class: "sdot " + (cls === "ok" ? "ok" : cls === "bad" ? "bad" : cls ? "warn" : ""), "aria-hidden": "true" }), txt)),
        sitePill(s.site, s.siteName),
        ["open", "accepted"].includes(q.status) && q.fromUser === u.id ? ghost("Cancel", async () => { if (await act(() => api("PATCH", "/api/rota/requests/" + q.id, { action: "cancel" }), "Cancelled")) render(); }, { class: "btn ghost sm" }) : null);
    })));
    return out;
  }

  /* ---------- my profile (everyone) ---------- */

  // My profile (src/profile.ts): the signed-in person's own start date (set by an admin) and the contact number,
  // email and home address they keep up to date. Private to them and admins; saving tells the admins what changed.
  async function renderProfile() {
    setHead("profile", "My profile", "Private to you and admins");
    const { profile: p } = await get("/api/rota/me/profile");
    if (!p) return [el("section", { class: "panel" }, el("p", { class: "note", text: "Your profile isn't available." }))];
    let version = p.version;
    const fld = (id, t, input, hint) => el("div", { class: "field" }, el("label", { class: "label", for: id, text: t }), input, hint ? el("p", { class: "note", text: hint }) : null);
    const phone = el("input", { type: "tel", id: "pf_phone", "data-rota-focus": "profile:phone", autocomplete: "tel", maxlength: 30, value: p.phone, placeholder: "e.g. 07700 900123" });
    const email = el("input", { type: "email", id: "pf_email", "data-rota-focus": "profile:email", autocomplete: "email", maxlength: 254, value: p.email, placeholder: "name@example.com" });
    const address = el("textarea", { id: "pf_address", "data-rota-focus": "profile:address", autocomplete: "street-address", maxlength: 300, rows: 4, placeholder: "House, street, town, postcode" });
    address.value = p.address;
    const msg = el("p", { class: "smsg", role: "alert" });
    // A failed PUT leaves this private draft mounted. Allow a tap to retry even
    // before the next successful request clears the offline indicator.
    const save = btn("Save my details", null, "btn", { type: "submit", "data-rota-focus": "profile:save", "data-w": null });
    const submit = async (event) => {
      event.preventDefault();
      if (save.hasAttribute("aria-disabled")) return;
      msg.textContent = "";
      const fields = { phone, email, address };
      const details = Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, field.value]));
      save.setAttribute("aria-disabled", "true");
      save.setAttribute("data-dirty", "");
      profileSaveSeq++;
      try {
        const r = await api("PUT", "/api/rota/me/profile", { ...details, ifVersion: version });
        version = r.profile.version;
        for (const [name, field] of Object.entries(fields)) {
          if (field.value === details[name]) {
            field.value = r.profile[name];
            field.removeAttribute("data-dirty");
          }
        }
        toast(r.changed.length ? "Saved. An admin has been told what changed." : "Nothing changed.");
      } catch (e) {
        msg.textContent = e.code === "conflict" ? "Your details were changed somewhere else. Reload the page to see them." : e.message;
      } finally {
        save.removeAttribute("aria-disabled");
        save.removeAttribute("data-dirty");
      }
    };
    const startText = p.startDate ? fmt(p.startDate, { day: "numeric", month: "long", year: "numeric" }) : "Not set yet";
    return [
      label("About you"),
      el("section", { class: "panel profile-start" }, el("div", {}, el("b", { text: "Start date" }), el("p", { class: "note", text: "Set by an admin" })), el("b", { text: startText })),
      label("Contact details"),
      el("form", { class: "panel profile-form", onsubmit: submit }, el("div", { class: "sfields" },
        fld("pf_phone", "Contact number", phone), fld("pf_email", "Contact email", email, "Rota emails go to this address too."),
        el("div", { class: "field wide" }, el("label", { class: "label", for: "pf_address", text: "Home address" }), address)),
        msg, el("div", { class: "row" }, save)),
      el("p", { class: "note", text: "Only you and admins can see these details. When you change them, an admin is told which details changed." }),
    ];
  }

  /* ---------- when I can work (everyone) ---------- */

  async function renderAvail([uid], isCurrent) {
    const me = await readRotaProfile();
    if (!isCurrent()) return [];
    R.approvers = me.approvers;
    const other = uid && uid !== me.user.id && isAdmin();
    let person = null;
    if (other) {
      person = (await loadWeek(R.week, true, isCurrent)).people.find((p) => p.id === uid);
      if (!isCurrent()) return [];
      if (!person) { go("settings"); return []; }
    }
    const canEdit = isAdmin();
    setHead("avail", other ? person.name : "When I can work", other ? "When they can work" : canEdit ? "Private to you and admins" : "Private to you and admins. Set by an admin",
      other ? { back: ["Rota settings", "settings"] } : {});
    let pattern = JSON.parse(JSON.stringify((other ? person.pattern : me.pattern) || {}));
    let sites = [...((other ? person.sites : me.sites) || [])];
    let primary = (other ? person.primarySite : me.primarySite) || null;
    sites = sites.filter((x) => x !== primary);
    let t;
    const saveSoon = () => { clearTimeout(t); t = setTimeout(async () => {
      const ok = await act(() => other ? api("PUT", "/api/rota/people/" + uid, { pattern, sites, primarySite: primary }) : api("PUT", "/api/rota/me/availability", { pattern, sites, primarySite: primary }), "Saved");
      if (ok && R.weekData) R.weekData._at = 0;
    }, 500); };
    const SITES = Object.entries(SITE_NAMES);
    if (!canEdit) {
      const rowsRO = el("div", { class: "list glass" }, ...DAYS.map((k, i) => el("div", { class: "lrow avrow" },
        el("b", { class: "dn", text: fmt(addDays("2026-11-09", i), { weekday: "short" }) }), el("span", { class: "s", text: availabilityLabel(pattern[k]) }))));
      const names = (ids) => SITES.filter(([id]) => ids.includes(id)).map(([, n]) => n).join(", ");
      const siteText = primary ? `Primary site: ${names([primary])}${sites.length ? ` · also ${names(sites)}` : ""}` : sites.length ? names(sites) : "Any site";
      return [label("Each week"), rowsRO,
        label("Sites"), el("section", { class: "panel" }, el("p", { text: siteText })),
        el("p", { class: "note", text: "Only an admin can change which days and sites you work. Ask them if something here is wrong." }),
        label("Time off"), timeOffList(me), el("div", { class: "row" }, btn("Ask for time off", event => askTimeOff(event, me.holidayManagement), "btn", { "data-rota-focus": "ask-time-off" })), ...emailSettings(me)];
    }

    const rows = el("div", { class: "list glass" });
    const drawRows = () => {
      const restore = rememberFocus(rows);
      rows.replaceChildren(...DAYS.map((k, i) => {
        const v = pattern[k] ?? "any";
        const on = v !== "off";
        const sw = el("input", { type: "checkbox", id: "av_" + k, "data-w": "", "data-rota-focus": "can-work:" + k, "aria-label": `${DAY_NAMES[i]}: can work` });
        sw.checked = on;
        sw.onchange = () => { pattern[k] = sw.checked ? "any" : "off"; drawRows(); saveSoon(); };
        const desc = availabilityLabel(v);
        const row = el("div", { class: "lrow avrow" }, el("b", { class: "dn", text: fmt(addDays("2026-11-09", i), { weekday: "short" }) }),
          on ? el("button", { type: "button", class: "tchip" + (v === "any" ? " any" : ""), "data-w": "", "aria-label": `${DAY_NAMES[i]}: ${desc}`, "aria-expanded": "false", "aria-controls": "av_times_" + k, onclick: (e) => {
            times.hidden = !times.hidden;
            e.currentTarget.setAttribute("aria-expanded", String(!times.hidden));
          } }, desc) : el("span", { class: "s", text: desc }),
          el("span", { class: "grow" }), el("label", { class: "rswitch" }, sw));
        const fromI = el("input", { type: "time", value: typeof v === "object" ? v.from || "" : "", "aria-label": `${DAY_NAMES[i]} from` });
        const toI = el("input", { type: "time", value: typeof v === "object" ? v.to || "" : "", "aria-label": `${DAY_NAMES[i]} until` });
        const setTime = (value) => {
          pattern[k] = value;
          drawRows();
          rows.querySelector(`[aria-controls="av_times_${k}"]`)?.focus({ preventScroll: true });
          saveSoon();
        };
        const apply = () => {
          const from = fromI.value, to = toI.value;
          if (from && to && to <= from) { toast("Until has to be after from."); return; }
          setTime(from || to ? { ...(from && { from }), ...(to && { to }) } : "any");
        };
        const times = el("div", { class: "avtimes", id: "av_times_" + k, hidden: true }, el("label", {}, "From ", fromI), el("label", {}, "Until ", toI),
          el("div", { class: "rota-actions" }, ghost("Any time", () => setTime("any"), { class: "btn ghost sm" }), btn("Set", apply, "btn sm")));
        return el("div", { class: "avwrap" }, row, times);
      }));
      restore();
    };
    drawRows();

    // A primary site (one), then other sites they can also work at. Only those, or any site if none is chosen.
    const primaryBox = el("div", { class: "fchips availability-sites", role: "radiogroup", "aria-label": "Primary site" });
    const siteBox = el("div", { class: "fchips availability-sites", role: "group", "aria-label": "Can also work at" });
    const siteNote = el("p", { class: "note" });
    const secondaryChips = SITES.map(([id, name]) => [id, el("button", {
      type: "button", class: "fchip", "data-w": "", "data-rota-focus": "secondary-site:" + id, onclick: () => {
        sites = sites.includes(id) ? sites.filter((site) => site !== id) : [...sites, id];
        updateSites();
        saveSoon();
      },
    }, name)]);
    const updateSites = () => {
      for (const [id, chip] of secondaryChips) {
        chip.hidden = id === primary;
        chip.setAttribute("aria-pressed", String(sites.includes(id)));
      }
      siteNote.textContent = primary ? "Only put on shifts at the primary site and any sites ticked." : "With no primary site and none ticked, any site.";
    };
    primaryBox.append(...[["", "Not set"], ...SITES].map(([id, name]) => el("label", { class: "fchip primary-site", "data-w": "" },
      el("input", { type: "radio", name: "primary-site", value: id, "data-rota-focus": "primary-site:" + id, checked: (primary || "") === id, onchange: (event) => {
        event.currentTarget.removeAttribute("data-dirty");
        primary = id || null;
        sites = sites.filter((site) => site !== primary);
        updateSites();
        saveSoon();
      } }), name)));
    siteBox.append(...secondaryChips.map(([, chip]) => chip));
    updateSites();

    if (other) {
      return [label("Each week"), rows, el("p", { class: "note", text: "Switch off days they can't work. Tap a day's time to give a from or until time." }),
        label("Primary site"), el("section", { class: "panel" }, primaryBox), label("Can also work at"), el("section", { class: "panel" }, siteBox, siteNote)];
    }
    return [label("Each week"), rows, el("p", { class: "note", text: "Switch off days you can't work. Tap a day's time to give a from or until time." }),
      label("Primary site"), el("section", { class: "panel" }, primaryBox), label("Can also work at"), el("section", { class: "panel" }, siteBox, siteNote),
      label("Time off"), timeOffList(me), el("div", { class: "row" }, btn("Ask for time off", event => askTimeOff(event, me.holidayManagement), "btn", { "data-rota-focus": "ask-time-off" })), ...emailSettings(me)];
  }

  // Rota emails: the address an admin set, and which emails this person gets (theirs to choose).
  const EMAIL_KINDS = [["published", "Rota published", "Your shifts when a week goes out"], ["changed", "My shifts change", "Added, moved or removed"],
    ["requests", "Requests and time off", "When they're approved or declined"], ["open", "Open shifts I could take", "At my sites, when I'm free"],
    ["holiday", "Holiday reminders", "Holiday left to book, and holiday added for extra hours"]];
  function emailSettings(me) {
    const m = me.email;
    if (!m) return [];
    const prefs = { ...m.prefs };
    const rows = EMAIL_KINDS.map(([k, t, s]) => {
      const sw = el("input", { type: "checkbox", id: "em_" + k, "data-w": "", "aria-label": t });
      sw.checked = !!prefs[k];
      sw.disabled = !m.address;
      sw.onchange = async () => {
        const want = sw.checked;
        if (!(await act(() => api("PUT", "/api/rota/me/emails", { prefs: { [k]: want } }), want ? "Emails on" : "Emails off"))) { sw.checked = !want; return; }
        prefs[k] = want;
      };
      return el("div", { class: "lrow emrow" }, el("span", { class: "t" }, el("b", { text: t }), el("span", { class: "s", text: s })), el("label", { class: "rswitch" }, sw));
    });
    // Managers and admins: the Monday summary, and the sites it covers.
    if (m.weeklySites) {
      let sites = [...m.weeklySites];
      const SITE_NAMES = [["roastery", "Roastery"], ["cafe", "Cafe"], ["asg", "ASG"], ["factory", "Factory"]];
      const chips = el("div", { class: "fchips emsites", role: "group", "aria-label": "Sites the Monday summary covers" });
      const drawChips = () => chips.replaceChildren(...SITE_NAMES.map(([id, nm]) => el("button", { type: "button", class: "fchip", "data-w": "", "aria-pressed": String(sites.includes(id)), disabled: !m.address || !prefs.weekly,
        onclick: async () => {
          const next = sites.includes(id) ? sites.filter((x) => x !== id) : [...sites, id];
          if (!next.length) { toast("Choose at least one site, or switch the summary off."); return; }
          if (await act(() => api("PUT", "/api/rota/me/emails", { weeklySites: next }), "Saved")) { sites = next; drawChips(); }
        } }, nm)));
      const sw = el("input", { type: "checkbox", id: "em_weekly", "data-w": "", "aria-label": "Monday summary" });
      sw.checked = !!prefs.weekly; sw.disabled = !m.address;
      sw.onchange = async () => {
        const want = sw.checked;
        if (!(await act(() => api("PUT", "/api/rota/me/emails", { prefs: { weekly: want } }), want ? "Monday summary on" : "Monday summary off"))) { sw.checked = !want; return; }
        prefs.weekly = want; drawChips();
      };
      drawChips();
      rows.push(el("div", { class: "lrow emrow" }, el("span", { class: "t" }, el("b", { text: "Monday summary" }), el("span", { class: "s", text: "What needs you at your sites, every Monday at 07:30" })), el("label", { class: "rswitch" }, sw)),
        el("div", { class: "lrow emrow" }, el("span", { class: "t" }, el("span", { class: "s", text: "Sites it covers" }), chips)));
    }
    return [label("Emails"), el("div", { class: "list glass" },
      el("div", { class: "lrow emrow" }, el("span", { class: "t" }, el("b", { text: m.address || "No email address yet" }),
        el("span", { class: "s" }, m.address ? "Change it in " : "Add an email address in ", el("a", { href: "#profile", class: "profile-link" }, "My profile"), "."))), ...rows),
      !m.ready ? el("p", { class: "note", text: "Rota emails aren't switched on for the team yet." }) : null].filter(Boolean);
  }

  function timeOffList(me) {
    return el("div", { class: "list glass" }, ...(me.timeOff.length ? me.timeOff.map((o) => {
      const days = Math.round((dOf(o.to) - dOf(o.from)) / 864e5) + 1;
      const range = o.from === o.to ? fmt(o.from, { weekday: "short", day: "numeric", month: "long" }) : `${fmt(o.from, { day: "numeric", month: "short" })}–${fmt(o.to, { day: "numeric", month: "short" })}`;
      const ap = approverText();
      const st = { approved: ["Approved", "ok"], requested: [`Waiting for ${ap === "An admin" ? "an admin" : ap}`, "warn"], declined: ["Declined", "bad"], cancelled: ["Cancelled", ""] }[o.status] || [o.status, ""];
      return el("div", { class: "lrow timeoff-row" }, el("span", { class: "t" }, el("b", { text: range }), el("span", { class: "s", text: [o.reason, plural(days, "day")].filter(Boolean).join(" · ") })),
        el("span", { class: "pill " + st[1], text: st[0] }),
        // Only an admin can change time off that has already started.
        ["requested", "approved"].includes(o.status) && o.to >= londonToday() && (mgr() || o.status === "requested" || o.from >= londonToday()) ? ghost("Cancel", async () => { if (await act(() => api("PATCH", "/api/rota/time-off/" + o.id, { status: "cancelled", ifVersion:o.version }), "Cancelled")) render(); }, { class: "btn ghost sm" }) : null);
    }) : [el("div", { class: "empty", text: "No time off booked." })]));
  }

  function askTimeOff(event, holidayManagement) {
    const trigger = event.currentTarget;
    if (holidayManagement) return leaveAction(trigger, ui => ui.request(undefined, undefined, trigger));
    const t = londonToday();
    const from = el("input", { type: "date", id: "t_from", value: addDays(t, 14), min: t });
    const to = el("input", { type: "date", id: "t_to", value: addDays(t, 14), min: t });
    from.onchange = () => { if (to.value < from.value) to.value = from.value; };
    const why = el("input", { type: "text", id: "t_why", maxlength: 200, placeholder: "e.g. Holiday" });
    const msg = el("p", { class: "smsg", role: "alert" });
    openSheet("Ask for time off", el("div", { class: "sbody" },
      el("div", { class: "sfields" }, el("div", { class: "field" }, el("label", { class: "label", for: "t_from", text: "First day" }), from),
        el("div", { class: "field" }, el("label", { class: "label", for: "t_to", text: "Last day" }), to),
        el("div", { class: "field wide" }, el("label", { class: "label", for: "t_why", text: "Reason (optional)" }), why)), msg,
      el("p", { class: "note", text: `${approverText()} approves it. You'll see the answer here.` }),
      el("div", { class: "sfoot" }, btn("Send", async () => {
        try { await api("POST", "/api/rota/time-off", { from: from.value, to: to.value, reason: why.value.trim() }); closeSheets(); toast("Asked. You'll see the answer under Time off."); render(); }
        catch (e) { msg.textContent = e.message; }
      }))), { left: cancelLink(), trigger });
  }

  /* ---------- requests (admins) ---------- */

  async function renderRequests(_args, isCurrent) {
    ++badgeRequest;
    const r = await get("/api/rota/requests");
    if (!isCurrent()) return [];
    updateBadge(r);
    setHead("requests", "Requests", R.badge ? `${plural(R.badge, "request")} ${R.badge === 1 ? "needs" : "need"} review` : "No requests need your review");
    const types = { annual: "Annual leave", unpaid: "Unpaid leave", sick: "Sick leave", unauthorised: "Unauthorised absence", legacy: "Unclassified time off" };
    const noRequests = (title, detail) => el("section", { class: "panel request-empty" }, el("span", { class: "tile green", "aria-hidden": "true" }, svgi(ICON.check)), el("div", { class: "t" }, el("b", { text: title }), el("p", { class: "note", text: detail })));
    const out = [el("h2", { class: "rota-section-heading", text: "Time off" + (r.timeOff.length ? ` · ${r.timeOff.length}` : "") })];
    out.push(r.timeOff.length ? el("div", { class: "list glass request-list" }, ...r.timeOff.map((t) => el("div", { class: "lrow request-card", "data-leave-request": t.id }, avatar(t.name),
      el("span", { class: "t" }, el("b", { text: t.name }), el("span", { class: "pill request-kind", text: types[t.kind] || "Time off" }),
        el("span", { class: "s", text: (t.from === t.to ? shortM(t.from) : `${shortM(t.from)} – ${shortM(t.to)}`) + (t.fromTime ? ` · ${t.fromTime}–${t.toTime}` : "") }),
        t.reason ? el("span", { class: "request-note", text: t.reason }) : null),
      el("span", { class: "acts" }, btn("Review request", event => {
        const trigger = event.currentTarget, hadFocus = document.activeElement === trigger;
        return leaveAction(trigger, ui => ui.review({...t, days: t.days || []}, trigger, hadFocus));
      }, "btn request-review", { "data-rota-focus": "review-absence:" + t.id })))))
      : noRequests("No leave requests waiting", "New requests will appear here for review."));
    // Extra hours claims (src/rota/extraHours.ts): approve as claimed, with other times, or decline with a reason.
    const claims = r.extraHours || [];
    out.push(el("h2", { class: "rota-section-heading", text: "Extra hours" + (claims.length ? ` · ${claims.length}` : "") }),
      claims.length ? el("div", { class: "list glass request-list" }, ...claims.map((c) => el("div", { class: "lrow request-card", "data-extra-claim": c.id }, avatar(c.name),
        el("span", { class: "t" }, el("b", { text: `${c.name} claimed ${claimHm(c.extraHours)} extra` }),
          el("span", { class: "pill request-kind", text: c.kind === "extra" ? "Not on the rota" : "Longer shift" }),
          el("span", { class: "s", text: `${shortM(c.day)} · ${c.siteName} · ${c.planned ? `rota ${c.planned.start}–${c.planned.end}, ` : ""}worked ${claimTimes(c.claimed)}` }),
          el("span", { class: "request-note", text: c.reason })),
        el("span", { class: "acts" }, btn("Review claim", (event) => reviewExtraClaim(c, event.currentTarget), "btn request-review", { "data-rota-focus": "review-extra:" + c.id })))))
        : noRequests("No extra hours waiting", "Claims staff send for extra hours will appear here for approval."));
    const isReady = q => q.kind === "claim" || q.status === "accepted";
    const ready = r.requests.filter(isReady), waiting = r.requests.filter(q => !isReady(q));
    const requestRow = (q) => {
      const s = q.shift;
      const line = `${shortM(s.day)} · ${s.start}–${s.end} · ${s.siteName}${s.job ? " · " + jobWord(s.job).toLowerCase() : ""}`;
      let title;
      if (q.kind === "claim") title = `${q.fromName} wants to pick up an open shift`;
      else if (q.status === "accepted") title = `${q.takerName} will cover ${q.fromName}'s shift`;
      else title = `${q.fromName} asked ${q.toUser ? q.toName : "anyone"} to cover · no reply yet`;
      const review = (event) => reviewShiftRequest(q, title, line, isReady(q), event.currentTarget);
      return el("div", { class: "lrow request-card" }, avatar(q.kind === "claim" ? q.fromName : q.takerName || q.fromName),
        el("span", { class: "t" }, el("b", { text: title }), el("span", { class: "s", text: line }), q.message ? el("span", { class: "s", text: `“${q.message}”` }) : null),
        el("span", { class: "acts" }, btn("Review request", review, "btn ghost request-review", { "data-rota-focus": "review-shift:" + q.id })));
    };
    out.push(el("h2", { class: "rota-section-heading", text: "Pickups and covers" + (ready.length ? ` · ${ready.length}` : "") }),
      ready.length ? el("div", { class: "list glass request-list" }, ...ready.map(requestRow))
        : noRequests("No shift requests ready for review", waiting.length ? "The requests below are waiting for a colleague to reply." : "New shift requests will appear here for review."));
    if (waiting.length) {
      const section = el("details", { class: "panel waiting-requests", open: R.waitingRequestsOpen ?? !R.badge },
        el("summary", { text: `Waiting for a reply · ${waiting.length}` }), el("div", { class: "list request-list" }, ...waiting.map(requestRow)));
      section.addEventListener("toggle", () => { if (section.isConnected) R.waitingRequestsOpen = section.open; });
      out.push(section);
    }
    return out;
  }

  function reviewShiftRequest(request, title, shift, ready, trigger) {
    const account = R.auth;
    const error = el("p", { class: "smsg", role: "alert" });
    const footer = el("div", { class: "sfoot" });
    const body = el("div", { class: "sbody" }, el("p", { class: "rota-review-title", text: title }),
      el("p", { class: "note", text: shift }), request.message ? el("blockquote", { class: "quote", text: request.message }) : null, error, footer);
    openSheet(request.kind === "claim" ? "Review shift pickup" : "Review shift cover", body, { left: cancelLink(), trigger });
    const showing = sheetContext();
    let saving = false;
    async function decide(action) {
      if (saving) return;
      saving = true;
      for (const button of footer.children) button.disabled = true;
      error.textContent = "";
      try {
        await api("PATCH", "/api/rota/requests/" + request.id, { action });
        if (R.auth !== account) return;
        if (R.weekData) R.weekData._at = 0;
        if (showing()) closeSheets();
        if (R.tab === "requests") refreshAfterSheet();
        else refreshBadge();
        toast(action === "approve" ? "Approved. The rota is updated." : "Declined.");
      } catch (e) {
        if (showing()) error.textContent = e.message;
      } finally {
        saving = false;
        for (const button of footer.children) button.disabled = false;
      }
    }
    footer.append(btn("Decline", () => decide("decline"), "btn ghost danger"));
    if (ready) footer.append(btn("Approve", () => decide("approve")));
  }

  const claimHm = (h) => { const m = Math.round(Math.abs(h) * 60), hh = Math.floor(m / 60), mm = m % 60; return hh && mm ? `${hh}h ${mm}m` : hh ? `${hh}h` : `${mm}m`; };
  const claimTimes = (t) => `${t.start}–${t.end}${t.breakMins ? ` (${t.breakMins} min break)` : ""}`;

  // An extra hours claim: the times can be changed before approving; declining needs a reason the person sees.
  function reviewExtraClaim(claim, trigger) {
    const account = R.auth;
    const error = el("p", { class: "smsg", role: "alert" });
    const footer = el("div", { class: "sfoot" });
    const start = el("input", { type: "time", id: "xh_start", step: 300, value: claim.claimed.start });
    const end = el("input", { type: "time", id: "xh_end", step: 300, value: claim.claimed.end });
    const brk = el("input", { type: "number", id: "xh_break", min: 0, max: 180, step: 5, inputmode: "numeric", value: String(claim.claimed.breakMins) });
    const note = el("input", { type: "text", id: "xh_note", maxlength: 300, placeholder: "Optional when approving; needed to decline" });
    const sum = el("p", { class: "note", "aria-live": "polite" });
    const fld = (id, t, input) => el("div", { class: "field" }, el("label", { class: "label", for: id, text: t }), input);
    const minsOf = (t) => /^\d\d:\d\d$/.test(t) ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3)) : null;
    const approve = btn("Approve", () => decide("approve"));
    function draw() {
      const s = minsOf(start.value), e = minsOf(end.value), b = Number(brk.value);
      const changed = start.value !== claim.claimed.start || end.value !== claim.claimed.end || b !== claim.claimed.breakMins;
      approve.textContent = changed ? "Approve with these times" : "Approve";
      if (s == null || e == null || e <= s || !Number.isInteger(b) || b < 0 || b >= e - s) { sum.textContent = "Enter a start before the finish and a break shorter than the time worked."; approve.disabled = true; return; }
      approve.disabled = false;
      const paid = (e - s - b) / 60, extra = paid - claim.plannedHours;
      sum.textContent = `${claimHm(paid)} paid${claim.planned ? ` (${extra >= 0 ? "+" : "−"}${claimHm(extra)} on the rota's ${claimHm(claim.plannedHours)})` : ""}`;
    }
    start.oninput = draw; end.oninput = draw; brk.oninput = draw;
    const body = el("div", { class: "sbody" },
      el("p", { class: "rota-review-title", text: `${claim.name}: ${claim.kind === "extra" ? "a shift that wasn't on the rota" : "longer on their shift"}` }),
      el("p", { class: "note", text: `${longD(claim.day)} · ${claim.siteName}${claim.planned ? ` · on the rota ${claimTimes(claim.planned)}` : ""}` }),
      el("blockquote", { class: "quote", text: claim.reason }),
      el("div", { class: "sfields" }, fld("xh_start", "Started", start), fld("xh_end", "Finished", end), fld("xh_break", "Unpaid break (minutes)", brk),
        el("div", { class: "field wide" }, el("label", { class: "label", for: "xh_note", text: "Note to them" }), note)),
      sum, error, footer);
    openSheet("Review extra hours", body, { left: cancelLink(), trigger });
    const showing = sheetContext();
    let saving = false;
    async function decide(action) {
      if (saving) return;
      if (action === "decline" && !note.value.trim()) { error.textContent = "Say why it's declined. They'll see this."; note.focus(); return; }
      saving = true;
      for (const button of footer.children) button.disabled = true;
      error.textContent = "";
      try {
        const times = action === "approve" ? { start: start.value, end: end.value, breakMins: Number(brk.value) } : {};
        await api("POST", `/api/rota/extra-hours/${encodeURIComponent(claim.id)}/decide`, { ifVersion: claim.version, action, note: note.value.trim(), ...times });
        if (R.auth !== account) return;
        if (R.weekData) R.weekData._at = 0;
        if (showing()) closeSheets();
        if (R.tab === "requests") refreshAfterSheet();
        else refreshBadge();
        toast(action === "approve" ? `Approved. ${first(claim.name)}'s hours are on the rota.` : "Declined. They'll get an email.");
      } catch (e) {
        if (showing()) error.textContent = e.message;
      } finally {
        saving = false;
        for (const button of footer.children) button.disabled = false;
        if (showing()) draw();
      }
    }
    footer.append(btn("Decline", () => decide("decline"), "btn ghost danger"), approve);
    draw();
  }

  /* ---------- more, private hours and business site settings ---------- */

  function renderMore() {
    setHead("more", "Rota tools", "");
    const row = (t, sub, ic, tile, fn) => el("button", { class: "lrow", type: "button", onclick: fn }, el("span", { class: "tile " + tile }, svgi(ICON[ic])),
      el("span", { class: "t" }, el("b", { text: t }), sub ? el("span", { class: "s", text: sub }) : null), el("span", { class: "chev" }, svgi(ICON.chevR)));
    const tools = (heading, ...rows) => el("section", { class: "rota-tool-group" }, el("h2", { class: "rota-section-heading", text: heading }), el("div", { class: "list glass" }, ...rows));
    return el("div", { class: "rota-tools-grid" },
      tools("Manage the rota",
        isAdmin() ? row("Holiday management", "Review leave, balances and absence history", "plane", "indigo", () => go("leave-admin")) : null,
        isAdmin() ? row("Hours", "Weekly hours against contracts, monthly hours for payroll", "hours", "blue", () => go(hoursWeekLink(R.hoursWeek || R.week))) : null,
        row(isAdmin() ? "Rota settings" : "Site rota settings", isAdmin() ? "Opening times, minimum cover and contract hours" : "Opening times and minimum cover", "setup", "grey", () => go("settings"))),
      tools("Your work", row("Open shifts", "Shifts you could pick up", "swap", "teal", () => go("swaps")),
        row("When I can work", "Your weekly pattern and time off", "avail", "indigo", () => go("avail")),
        row("Report sickness", "Record sickness or an early finish", "sick", "red", () => go("sick")),
        row("Claim extra hours", "Hours you worked beyond the rota, for approval", "hours", "green", () => go("extra")),
        row("My profile", "Your contact details and start date", "profile", "blue", () => go("profile"))),
      !inAdmin && tools("Account", ...accountItems().map(([t, ic, fn, danger]) => el("button", { class: "lrow" + (danger ? " danger" : ""), type: "button", onclick: fn },
        el("span", { class: "tile " + (danger ? "red" : "grey") }, svgi(ICON[ic])), el("span", { class: "t" }, el("b", { text: t }), danger ? el("span", { class: "s", text: "Signed in as " + R.auth.user.name }) : null)))));
  }

  // Hours: a week (against contracts) or a calendar month for payroll (src/rota/payroll.ts), with CSVs.
  const monthAdd = (m, n) => { const d = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 + n, 1)); return d.toISOString().slice(0, 7); };
  const monthLabel = (m) => fmt(m + "-01", { month: "long", year: "numeric" });
  const hoursMonthLink = (month) => "hours/month/" + month;
  const hoursWeekLink = (week) => inAdmin ? "hours/week/" + week : "hours";
  const payrollWeekLink = (week) => "hours/pay-week/" + week;
  const adminPayroll = (mode, period) => {
    const hub = new URL(inAdmin ? window.parent.location.href : R.links.admin || "/admin", location.origin);
    hub.hash = "payment-hub/reconciliation?" + new URLSearchParams({tool:"payroll", mode, period});
    return hub.href;
  };
  const hoursSwitch = () => el("div", { class: "row hmode" }, seg([["week", "Week"], ["month", "Month"]], R.hoursMode || "week", (v) => {
    R.hoursMode = v;
    go(v === "month" ? hoursMonthLink(R.hoursMonth || londonToday().slice(0, 7)) : hoursWeekLink(R.hoursWeek || R.week));
  }, "Show hours for"));

  async function renderHours([mode, period, ...extra], isCurrent) {
    // Admin links carry the exact Monday selected in Payroll, including on refresh and Back.
    if (inAdmin && !mode) R.hoursMode = "week";
    const datedWeek = inAdmin && (mode === "week" || mode === "pay-week");
    if (datedWeek) {
      if (extra.length || !/^\d{4}-\d{2}-\d{2}$/.test(period) || !Number.isFinite(Date.parse(period)) || monday(period) !== period) {
        throw new Error("Choose a valid week starting on Monday.");
      }
      R.week = period;
    }
    if (datedWeek || (mode === "pay-week" && /^\d{4}-\d{2}-\d{2}$/.test(period))) {
      R.hoursMode = "week";
      R.hoursWeek = period;
      if (mode === "pay-week") return renderPayrollHours(period, false, isCurrent);
    }
    if (mode === "month" && /^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
      R.hoursMode = mode;
      R.hoursMonth = period;
    }
    if (R.hoursMode === "month") {
      const month = R.hoursMonth || (R.hoursMonth = londonToday().slice(0, 7));
      return renderPayrollHours(month, true, isCurrent);
    }
    const w = R.hoursWeek || (R.hoursWeek = R.week);
    const r = await get("/api/rota/hours?start=" + w);
    if (!isCurrent()) return [];
    setHead("hours", "Hours", `All sites${r.published ? "" : " · draft"}`, {
      back: ["More", "more"],
      actions: weekNav(r.week, (week) => {
        if (inAdmin) return go(hoursWeekLink(week));
        R.hoursWeek = week;
        render({ animate: week !== r.week });
      }),
    });
    const names = { roastery: "Roastery", cafe: "Cafe", asg: "ASG", factory: "Factory", office: "Office" };
    const stats = el("div", { class: "stat3 hstats" }, ...Object.entries(r.siteTotals).filter(([id, h]) => h || !["factory", "office"].includes(id)).map(([id, h]) => el("div", { class: "stat glass" }, el("b", { text: hrs(h) }), el("span", { text: names[id] }))));
    const table = el("table", { class: "htable" },
      el("thead", {}, el("tr", {}, el("th", { scope: "col", text: "Person" }), el("th", { scope: "col", class: "n", text: "Hours" }), el("th", { scope: "col", class: "n", text: "Contract" }), el("th", { scope: "col", class: "n", text: "Overtime" }))),
      el("tbody", {}, ...r.people.map((p) => el("tr", {}, el("th", { scope: "row", text: p.name }),
        el("td", { class: "n", text: hrs(p.rotaHours) + (p.amended ? "*" : ""), title: p.amended ? `Planned ${hrs(p.plannedHours)}h; ${plural(p.amended, "shift")} amended on the day` : "" }),
        el("td", { class: "n", text: contractLabel(p) || "–" }),
        el("td", { class: "n" + (p.overtime ? " over" : p.shortOfMin ? " short" : ""), text: p.overtime ? `+${hrs(p.overtime)}` : p.shortOfMin ? `−${hrs(p.shortOfMin)}` : "–", title: p.overtime ? "Overtime" : p.shortOfMin ? "Short of their minimum" : "" })))),
      el("tfoot", {}, el("tr", {}, el("th", { scope: "row", text: "Total" }), el("td", { class: "n", text: hrs(r.total) }), el("td"), el("td", { class: "n" + (r.overtime ? " over" : ""), text: r.overtime ? `+${hrs(r.overtime)}` : "–" }))));
    return [hoursSwitch(), stats, el("section", { class: "panel tablepanel", tabindex: 0, "aria-label": "Weekly hours by person" }, table),
      el("p", { class: "note", text: `Paid hours on the rota (unpaid breaks taken off), including changes not yet published. Overtime (+) is anything over someone's maximum contracted hours; − is hours short of their minimum.${r.people.some((p) => p.amended) ? " * Includes shifts amended on the day." : ""}${r.openHours ? ` ${hrs(r.openHours)} hours of open shifts aren't counted.` : ""}` }),
      el("div", { class: "row hdl" },
        el("a", { class: "btn", href: inAdmin ? adminPayroll("week", r.week) : "#" + payrollWeekLink(r.week), target: workspaceTarget }, "Review this week for payroll"),
        el("a", { class: "btn ghost", href: `/api/rota/hours?start=${r.week}&format=csv`, download: `rota-hours-${r.week}.csv` }, "Download rota hours CSV"))];
  }

  async function renderPayrollHours(period, monthly, isCurrent) {
    const query = `/api/rota/hours?${monthly ? "month" : "payWeek"}=${period}`;
    const r = await get(query);
    if (!isCurrent()) return [];
    const month = londonToday().slice(0, 7);
    const setMonth = (value) => go(hoursMonthLink(value));
    const dateRange = `${shortM(r.from)}–${shortM(r.to)} ${r.to.slice(0, 4)}`;
    setHead("hours", monthly ? "Hours" : "Payroll", `${monthly ? monthLabel(r.month) + " · all sites · for payroll" : dateRange + " · all sites"}`, {
      back: monthly ? ["More", "more"] : ["Weekly rota hours", hoursWeekLink(period)],
      actions: monthly ? [periodNav("month", {
        label: monthLabel(r.month), value: r.month + "-01", select: day => setMonth(day.slice(0, 7)),
        previous: () => setMonth(monthAdd(r.month, -1)), next: () => setMonth(monthAdd(r.month, 1)),
        reset: r.month === month ? null : () => setMonth(month), resetLabel: "This month",
      })] : weekNav(r.from, week => go(payrollWeekLink(week))),
    });
    return [monthly ? hoursSwitch() : el("div", { class: "row hmode" }, el("a", { class: "btn ghost", href: "#" + hoursWeekLink(period) }, "Weekly rota hours")),
      ...SCPayroll.review(r, monthly),
      el("div", { class: "row hdl" }, el("a", { class: "btn", href: adminPayroll(monthly ? "month" : "week", period), target: workspaceTarget }, "Review payroll in People"))];
  }

  async function renderSettings([siteId], isCurrent) {
    setHead("settings", isAdmin() ? "Rota settings" : "Site rota settings", isAdmin() ? "Opening times, minimum cover and contracted hours" : "Opening times and minimum cover", { back: ["More", "more"] });
    const [sites, wk] = await Promise.all([get("/api/rota/sites"), isAdmin() ? loadWeek(R.week, true, isCurrent) : Promise.resolve(null)]);
    if (!isCurrent()) return [];
    const out = [label("Sites")];
    const dayAb = (n) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][n];
    const configured = sites.sites.filter(site => !site.adHoc);
    const selectedSite = configured.find(site => site.id === siteId);
    if (selectedSite) out.push(el("a", { class: "btn ghost sm", href: "#settings", style: "justify-self:start" }, "All rota settings"));
    out.push(el("div", { class: "list glass" }, ...(selectedSite ? [selectedSite] : configured).map((s) => {
      const o = el("input", { type: "time", value: s.opensAt || "", "aria-label": `${s.name} opens at` });
      const c = el("input", { type: "time", value: s.closesAt || "", "aria-label": `${s.name} closes at` });
      const n = el("input", { type: "number", value: String(s.minPeople), min: 0, max: 20, inputmode: "numeric", "aria-label": `${s.name} minimum people on shift` });
      // Days with other hours (Sundays everywhere, Saturdays at ASG…): leave a day empty for the usual hours.
      const dayIns = DAYS.map((k, i) => {
        const h = s.dayHours?.[k] || {};
        const di = el("input", { type: "time", value: h.opensAt || "", "aria-label": `${s.name} opens on ${DAY_NAMES[i]}s` });
        const dc = el("input", { type: "time", value: h.closesAt || "", "aria-label": `${s.name} closes on ${DAY_NAMES[i]}s` });
        const closed = s.closedDays.includes((i + 1) % 7);
        return { k, i, di, dc, closed };
      });
      const daySummary = () => DAYS.map((k, i) => s.dayHours?.[k] ? `${DAY_NAMES[i].slice(0, 3)} ${s.dayHours[k].opensAt}–${s.dayHours[k].closesAt}` : null).filter(Boolean).join(", ");
      const sumLine = el("span", { class: "s" });
      const drawSum = () => { sumLine.textContent = daySummary() || "Same hours every day"; };
      drawSum();
      const dayGrid = el("details", { class: "dayhours" }, el("summary", {}, el("b", { text: "Hours by day" }), sumLine),
        el("div", { class: "dhgrid" }, el("div", { class: "dhrow dhhead", "aria-hidden": "true" }, el("span", { text: "Day" }), el("span", { text: "Opens" }), el("span", { text: "Closes" })),
          ...dayIns.map(({ i, di, dc, closed }) => el("div", { class: "dhrow" },
            el("span", { class: "dhday" }, el("span", { class: "dn", text: DAY_NAMES[i] }), closed ? el("span", { class: "s", text: "Closed" }) : null),
            el("label", {}, el("span", { class: "dhlabel", "aria-hidden": "true", text: "Opens" }), di),
            el("label", {}, el("span", { class: "dhlabel", "aria-hidden": "true", text: "Closes" }), dc)))),
        el("p", { class: "note", text: "Leave a day empty to use the usual hours above." }));
      const sv = btn("Save", async () => {
        const dayHours = {};
        for (const { k, di, dc } of dayIns) if (di.value || dc.value) dayHours[k] = { opensAt: di.value || null, closesAt: dc.value || null };
        const r = await act(() => api("PUT", "/api/rota/sites/" + s.id, { opensAt: o.value || null, closesAt: c.value || null, minPeople: Number(n.value || 0), dayHours }), `${s.name} saved`);
        if (r) { s.dayHours = r.dayHours; drawSum(); if (R.weekData) R.weekData._at = 0; }
      }, "btn sm");
      const status = !s.inUse ? "Not in use yet: set it up in the diary first" : s.closedDays.length ? `Closed ${s.closedDays.map(dayAb).join(", ")} (from the diary's Setup)` : "Open every day (from the diary's Setup)";
      return el("div", { class: "lrow setrow" }, el("span", { class: "t" }, el("b", { text: s.name }), el("span", { class: "s", text: status })),
        el("span", { class: "setf" }, el("label", {}, el("span", { text: "Usually opens" }), o), el("label", {}, el("span", { text: "Usually closes" }), c), el("label", {}, el("span", { text: "Min people" }), n), sv),
        dayGrid);
    })));
    out.push(el("p", { class: "note", text: "Cover is checked hour by hour between opening and closing, using each day's own hours where it has them. Which days each site opens comes from the diary's Setup, and planned closures from Closures & holidays." }));
    const adHoc = sites.sites.filter((s) => s.adHoc);
    if (adHoc.length) out.push(el("p", { class: "note", text: `${joinAnd(adHoc.map((s) => "the " + s.name)).replace(/^t/, "T")} ${adHoc.length === 1 ? "is" : "are"} used as needed: you can put people there any day, with no opening hours or minimum cover to check.` }));
    if (isAdmin() && !selectedSite) {
    out.push(label("Contracted hours a week"));
    out.push(el("div", { class: "list glass" }, ...wk.people.map((p) => {
      const opts = { type: "number", min: 0, max: 80, step: 0.5, inputmode: "decimal", placeholder: "–" };
      const lo = el("input", { ...opts, value: p.contractMin == null ? "" : String(p.contractMin), "aria-label": `${p.name} minimum contracted hours a week` });
      const hi = el("input", { ...opts, value: p.contractMax == null ? "" : String(p.contractMax), "aria-label": `${p.name} maximum contracted hours a week` });
      const save = async () => {
        const body = { contractMin: lo.value === "" ? null : Number(lo.value), contractMax: hi.value === "" ? null : Number(hi.value) };
        const r = await act(() => api("PUT", "/api/rota/people/" + p.id, body), `${first(p.name)}: ${contractLabel(body) || "no"} contracted hours`);
        if (r) { p.contractMin = r.contractMin; p.contractMax = r.contractMax; if (R.weekData) R.weekData._at = 0; }
        else { lo.value = p.contractMin == null ? "" : String(p.contractMin); hi.value = p.contractMax == null ? "" : String(p.contractMax); }
      };
      lo.onchange = save; hi.onchange = save;
      return el("div", { class: "lrow crow" }, avatar(p.name), el("span", { class: "t" }, el("b", { text: p.name }), el("span", { class: "s", text: ROLE[p.role] || "" })),
        el("span", { class: "crange" }, el("label", { class: "chours" }, el("span", { text: "Min" }), lo), el("label", { class: "chours" }, el("span", { text: "Max" }), hi)));
    })));
    if (isAdmin()) {
      // Which days and sites people work is set in the admin section (Admin → People → Edit availability).
      out.push(label("When people can work"));
      out.push(el("div", { class: "list glass" }, el("a", { class: "lrow", href: (R.links.admin || "/admin") + "#people", target: workspaceTarget }, svgi(ICON.avail),
        el("span", { class: "t" }, el("b", { text: "Change in Admin" }), el("span", { class: "s", text: "Admin → People → open someone → Edit availability" })), svgi(ICON.chevR))));
    }
    out.push(el("p", { class: "note", text: "Hours over someone's maximum show as overtime on the rota, in Hours and in their own shifts. Under the minimum shows as a note while planning." }));
    out.push(el("p", { class: "note", text: "Everyone with an active account can be on the rota. Add people and change roles in Admin → People." }));
    }
    return out;
  }

  /** The card on My shifts and Holidays that opens the form. */
  const sicknessLink = () => el("a", { href: "#sick", class: "sick-link" }, el("span", { class: "sick-link-ic", "aria-hidden": "true" }, svgi(ICON.sick)),
    el("span", {}, el("b", { text: "Report sickness" }), el("span", { text: "Off sick or went home early" })), el("span", { class: "sick-link-go", "aria-hidden": "true" }, svgi(ICON.chevR)));

  /** The card on My shifts that opens Claim extra hours (public/rota/extra.js). */
  const extraLink = () => el("a", { href: "#extra", class: "extra-link" }, el("span", { class: "sick-link-ic", "aria-hidden": "true" }, svgi(ICON.hours)),
    el("span", {}, el("b", { text: "Claim extra hours" }), el("span", { text: "Worked longer than the rota? Send it for approval" })), el("span", { class: "sick-link-go", "aria-hidden": "true" }, svgi(ICON.chevR)));

  // The template's asset URLs are fingerprinted with this page. Load code and styles together,
  // and let the same route retry if a download fails while the device is offline.
  function rotaFeature(name, create) {
    let pending, view, attempts = 0;
    const template = document.getElementById('rota-' + name + '-assets');
    async function load() {
      const url = new URL(template.content.querySelector('script').getAttribute('src'), location.href);
      if (attempts++) url.searchParams.set('sc-asset-retry', String(attempts));
      const sheet = template.content.querySelector('link').cloneNode();
      sheet.dataset.scManaged = '1';
      const styled = new Promise((resolve, reject) => {
        sheet.onload = resolve;
        sheet.onerror = () => reject(new Error("Couldn't load " + sheet.href));
        document.head.append(sheet);
      });
      let timer;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out loading ' + name)), 10000);
      });
      try {
        const [module] = await Promise.race([Promise.all([import(url.href), styled]), deadline]);
        view = create(module.default);
        return view;
      } catch (error) {
        sheet.remove();
        pending = null;
        window.SCReportError?.(error.message, error.stack || '', { quiet: true });
        throw new Error("Couldn’t load this section. Check your connection and try again.");
      } finally { clearTimeout(timer); }
    }
    return {
      files: () => !pending && template && [template.content.querySelector("script").src, template.content.querySelector("link").href],
      load: () => pending ??= load(),
      ready: () => Boolean(view),
      clear: () => view?.clear(),
    };
  }

  const Leave = rotaFeature('leave', create => create({
    el, btn, ghost, label, empty, api, get, openSheet, closeSheets, cancelLink, setHead, go, R, mgr, toast, render, fmt, shortM, addDays, monday, londonToday, periodNav, sicknessLink, rememberFocus, refreshAfterSheet, sheetContext,
  }));
  const Sick = rotaFeature('sickness', create => create({
    el, svgi, btn, api, get, setHead, go, toast, fmt, addDays, monday, londonToday, londonNow, isAdmin, me: () => R.auth.user,
  }));
  const Extra = rotaFeature('extra', create => create({
    el, svgi, btn, api, get, setHead, go, toast, fmt, londonToday, me: () => R.auth.user,
  }));
  const Planner = rotaFeature('planner', create => create({
    R, ICON, DAYS, DAY_NAMES, HUE, ROLE, SITE_TONE, wide, replaceRoute, workspaceTarget, inAdmin, notifyAdmin,
    api, get, act, go, render, setHead, toast, openSheet, closeSheets, cancelLink, rememberFocus, refreshAfterSheet, refreshPage, sheetContext,
    avatar, btn, ghost, label, empty, seg, dayStrip, twoTap, openDays, hueStyle,
    fmt, short, shortM, longD, weekLabel, weekNav, first, plural, joinAnd,
    amendWhy, effE, effS, shownSpan, span, notWorked, jobWord, hhmm, mins, hrs,
    hoursOn, hoursBar, contractLabel, loadWeek, readWeek,
  }));

  SCStaffNavigation.preloadOnPress(control => {
    if (!R.auth || R.offline) return;
    const page = control.dataset.rotaFocus?.match(/^(?:tab|side):([a-z-]+)$/)?.[1] ||
      (control.matches('.sick-link[href="#sick"]') && "sick") || (control.matches('.extra-link[href="#extra"]') && "extra");
    if (!page || !allowed(page)) return;
    if (page === "leave" || page === "leave-admin") return Leave.files();
    if (page === "sick") return Sick.files();
    if (page === "extra") return Extra.files();
    if (page === "week") return Planner.files();
  });

  async function leaveAction(trigger, action) {
    const contextIsCurrent = sheetContext();
    try {
      const ui = await Leave.load();
      if (contextIsCurrent() && trigger.isConnected) return await action(ui);
    } catch (error) { if (contextIsCurrent()) toast(error.message); }
  }

  function featurePage(feature, method, read) {
    return async (args, isCurrent, loaded, onMount) => {
      const owner = R.auth;
      const prefetched = read && !feature.ready();
      const [ui, data] = await Promise.all([feature.load(), loaded ?? read?.(args)]);
      if (!isCurrent() || R.auth !== owner) return [];
      // A role or session can change while the public feature is still downloading.
      if (prefetched && !(await SC.ensureSession({ force: true, afterPending: true }))) {
        throw new Error("Couldn't verify your sign-in. Try again.");
      }
      if (!isCurrent() || R.auth !== owner) return [];
      return ui[method](args, isCurrent, data, onMount);
    };
  }

  function readHolidays() {
    R.leaveMonth ||= londonToday().slice(0, 7) + '-01';
    const from = monday(R.leaveMonth), to = addDays(from, 55);
    return Promise.all([get('/api/rota/leave/dashboard'), get('/api/rota/leave/calendar?from=' + from + '&to=' + to)]);
  }

  const PAGE_RENDER = {
    sick: featurePage(Sick, 'page'), extra: featurePage(Extra, 'page'), leave: featurePage(Leave, 'dashboard', readHolidays), "leave-admin": featurePage(Leave, 'admin'),
    week: featurePage(Planner, 'week', ([day, mode]) => mode === 'fortnight' ? undefined : readWeek(planningWeek(day))),
    day: featurePage(Planner, 'day'),
    mine: renderMine, swaps: renderSwaps, avail: renderAvail, profile: renderProfile,
    requests: renderRequests, more: renderMore, hours: renderHours, settings: renderSettings,
  };

  /* ---------- start ---------- */

  // Safari can bring the page back from memory after the session has ended: check, and go to sign-in if so.
  SC.recheckOnPageshow(signedOut);
  if (inAdmin) window.addEventListener("sc:session-invalid", signedOut, { once: true });

  function startStaffNavigation() {
    const u = R.auth.user;
    $("#avatarBtn").replaceChildren(el("span", { class: "sc-sr-only", text: "Account " }), initials(u.name));
    SCStaffNavigation.watch("rota", { userId: u.id, role: u.role, links: R.links, ordersAccess: R.auth.capabilities?.staffOrders === true });
    const lastPage = SCStaffNavigation.read("rota", u.id);
    if (!location.hash && typeof lastPage === "string" && allowed(lastPage)) replaceRoute(lastPage);
    $("#avatarBtn").addEventListener("click", (e) => openAcctMenu(e.currentTarget));
    $("#avatarBtn").addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown") return;
      e.preventDefault();
      openAcctMenu(e.currentTarget);
    });
    $("#closePeopleSheet").addEventListener("click", closeSheets);
    $("#snav").addEventListener("click", (e) => { const a = e.target.closest("a[href^='#']"); if (a) { e.preventDefault(); go(a.getAttribute("href").slice(1)); } });
    window.addEventListener("resize", () => {
      if (activeOverlay === $("#acctMenu")) positionAccountMenu(overlayTrigger);
    });
  }

  async function start() {
    try {
      const auth = await SC.startSession({ clear: () => {
        renderSeq++; Leave.clear(); Sick.clear(); Extra.clear(); Planner.clear();
        R.auth = null; renderedDayOwner = undefined; R.weekData = null; R.leaveMonth = ""; R.approvers = []; R.everyone = false;
        R.focusPerson = null; R.peopleQuery = ""; R.waitingRequestsOpen = undefined;
        for (const key of Object.keys(HUE.id)) delete HUE.id[key]; for (const key of Object.keys(HUE.name)) delete HUE.name[key];
        closeSheets(); for (const id of ["#page", "#sheet", "#peopleList", "#acctMenu", "#snav", "#tabbar", "#avatarBtn"]) $(id)?.replaceChildren();
        if (!inAdmin) SCStaffNavigation.clear();
        $("#pageTitle").textContent = ""; $("#pageSub").textContent = ""; $("#pageAction").replaceChildren();
      } });
      if (!auth) return;
      if (inAdmin) {
        // A different admin could have signed in between opening the workspace and loading the planner.
        const expected = window.frameElement && window.parent.SC?.sessionHeaders();
        if (auth.user.role !== "admin" || expected?.["x-expected-user-role"] !== "admin" ||
            expected["x-expected-user-id"] !== auth.user.id) return signedOut();
        syncAdminTheme();
      }
      R.auth = auth; R.links = auth.links || R.links;
    } catch (e) {
      $("#page").replaceChildren(el("div", { class: "empty", text: e.message || "Couldn't load the rota." }));
      return;
    }
    if (!inAdmin) startStaffNavigation();
    $("#sheetVeil").addEventListener("click", closeSheets);
    document.addEventListener("keydown", handleOverlayKeys);
    window.addEventListener("hashchange", render);
    window.visualViewport?.addEventListener("resize", fitShiftEditor);
    window.visualViewport?.addEventListener("scroll", fitShiftEditor);
    if (inAdmin) {
      const viewport = window.parent.visualViewport;
      viewport?.addEventListener("resize", fitShiftEditor);
      viewport?.addEventListener("scroll", fitShiftEditor);
      window.addEventListener("pagehide", event => {
        if (event.persisted) return;
        viewport?.removeEventListener("resize", fitShiftEditor);
        viewport?.removeEventListener("scroll", fitShiftEditor);
      });
    }
    wide.addEventListener("change", () => {
      if (R.tab === "week" || R.tab === "mine") render({ preserveOverlay: true });
    });
    $("#page").addEventListener("pointerdown", event => {
      if (event.isPrimary && event.button === 0 && event.target.closest?.("button[draggable=true][data-shift-id]")) shiftPointer = event.pointerId;
    }, true);
    const releasePointer = event => { if (event.pointerId === shiftPointer) shiftPointer = null; };
    window.addEventListener("pointerup", releasePointer, true);
    window.addEventListener("pointercancel", releasePointer, true);
    window.addEventListener("dragend", () => { shiftPointer = null; }, true);
    window.addEventListener("blur", () => { shiftPointer = null; });
    // Coming back to the tab or back online refreshes the page when the planner is idle.
    let hiddenAt = 0;
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) { hiddenAt = Date.now(); return; }
      if (Date.now() - hiddenAt > 30000 && !busy()) { refreshBadge(); refreshPage(); }
    });
    window.addEventListener("online", async () => {
      if (await SC.ensureSession() && !busy()) refreshPage();
    });
    // Rota revisions include staff account changes. Wait until the planner is idle to redraw.
    // An embedded planner shares Admin’s socket and change polling. Keep its
    // own editor, identity and draft checks in the document that owns them.
    const canRefresh = () => R.auth && !invalidated && !busy() && !document.documentElement.hasAttribute("data-sc-session-locked");
    const refresh = () => {
      if (!canRefresh()) return;
      if (R.weekData) R.weekData._at = 0;
      refreshBadge();
      return refreshPage();
    };
    if (!inAdmin) SC.watchChanges(10000, (c) => c.rota, canRefresh, refresh, true);
    // Typing into a page's form marks it, so a refresh doesn't throw it away.
    $("#page").addEventListener("input", (e) => { if (e.target.matches("input,select,textarea")) e.target.setAttribute("data-dirty", ""); });
    const initialRender = render();
    refreshBadge();
    if (inAdmin) {
      await initialRender;
      if (!R.auth || invalidated) return;
      notifyAdmin("admin-rota-ready", {canRefresh, refresh});
      // A shortcut can open its editor while the frame is still hidden by the loading message.
      if (activeOverlay) {
        fitShiftEditor();
        activeOverlay.focus({ preventScroll: true });
      }
    }
  }
  start();
})();
