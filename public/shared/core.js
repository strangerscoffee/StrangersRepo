// Helpers shared by the diary, rota, Admin, customer wholesale and staff fulfilment apps. A classic script loaded before each app's own scripts; it defines window.SC, and makes the
// page's clock the server's (see "the time" below). Only what is the same in every app that uses it lives here: an app with different needs keeps its
// own (the diary's dates are the device's local days, the admin section builds HTML only through its escaping
// html`` template).
(() => {
  "use strict";

  /* ---------- the time: the server's, in UK time ----------
   * Every page runs on the server's clock, not the device's: a shop iPad left on manual time, the wrong time zone
   * or a clock reset by a flat battery would otherwise put readings on the wrong day or at the wrong time. Every
   * response from the site says the server's time (the x-now header, src/index.ts); each page works out how far
   * its device is off and from then on Date.now() and new Date() (with no arguments) give the server's time,
   * everywhere on the page. The last difference is remembered, so it holds offline too. Dates and times are then
   * shown in UK time (Europe/London), whatever time zone the device is set to. */
  const RealDate = Date;
  let offset = 0, bestRtt = Infinity, learnedAt = 0;
  try { const c = JSON.parse(localStorage.getItem("sc.clock") || "null"); if (c && Number.isFinite(c.offset)) offset = c.offset; } catch (e) {}
  class ServerDate extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(RealDate.now() + offset); }
    static now() { return RealDate.now() + offset; }
  }
  window.Date = ServerDate;
  // The same order edit retried by this tab gets the same operation key.
  // Keep no payload or persistent client identifier. The old ifVersion check
  // still protects browsers without Web Crypto and all other mutation paths.
  let commandSalt;
  async function orderKey(path, body, generation) {
    commandSalt ||= crypto.getRandomValues(new Uint8Array(16)).join(".");
    const bytes = new TextEncoder().encode(JSON.stringify([commandSalt, generation, path, body]));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  }
  // An authenticated staff proof can opt this tab into aggregate performance
  // measurement. No standalone beacons, local identifiers, URLs or error text.
  let metrics;
  function stopMetrics() { metrics?.stop(); metrics = null; }
  function privateBrowsingSignal() {
    return navigator.globalPrivacyControl === true || /^(1|yes)$/i.test(navigator.doNotTrack || "");
  }
  // The Reliability view only gets anonymous elapsed times from this tab.
  // Follow the signed-in metrics opt-in unless an admin starts/stops a local check.
  let localTiming, samples;
  function tabSeries() {
    if (sessionInvalid || sessionIdentity?.role !== "admin" || privateBrowsingSignal()) {
      localTiming = false;
      return samples = null;
    }
    if (!(localTiming ?? metrics)) return samples = false;
    return samples ||= { page: [], read: [], write: [] };
  }
  function tabTimings(enabled) {
    if (typeof enabled === "boolean") localTiming = enabled;
    const tab = tabSeries();
    if (!tab) return tab;
    const load = performance.getEntriesByType?.("navigation")[0]?.loadEventEnd;
    return { load: Math.round(load || 0), page: tab.page.slice(), read: tab.read.slice(), write: tab.write.slice() };
  }
  function timer(key) {
    const tab = tabSeries();
    if (!tab || document.hidden) return;
    const start = performance.now(), generation = sessionGeneration;
    return () => {
      if (generation !== sessionGeneration || document.hidden || tabSeries() !== tab) return;
      const times = tab[key];
      if (times.length === 40) times.shift();
      times.push(Math.round(performance.now() - start));
    };
  }
  addEventListener("sc:session-invalid", () => { samples = null; localTiming = undefined; });

  function workspaceMetrics() {
    let observer, navigationSent = false, next = performance.now() + 1000;
    let interaction = 0, slowest = 0, calls = 0, failed = 0, errors = 0;
    const bucket = ms => Math.min(7500, Math.ceil(Math.max(0, ms || 0) / 8));
    const countError = () => { errors = Math.min(255, errors + 1); };
    try {
      if (PerformanceObserver.supportedEntryTypes.includes("event")) {
        observer = new PerformanceObserver(list => {
          for (const entry of list.getEntries()) if (entry.interactionId) {
            interaction = Math.max(interaction, bucket(entry.duration));
          }
        });
        observer.observe({ type: "event", durationThreshold: 16 });
      }
    } catch { /* Event Timing is optional. */ }
    addEventListener("error", countError);
    addEventListener("unhandledrejection", countError);
    addEventListener("sc:session-invalid", stopMetrics);
    return {
      stop() {
        observer?.disconnect();
        removeEventListener("error", countError);
        removeEventListener("unhandledrejection", countError);
        removeEventListener("sc:session-invalid", stopMetrics);
      },
      api(elapsed, failure) {
        slowest = Math.max(slowest, bucket(elapsed));
        calls = Math.min(255, calls + 1);
        if (failure) failed = Math.min(255, failed + 1);
      },
      attach(headers) {
        if (performance.now() < next || document.hidden) return;
        // Navigation load, first contentful paint, slowest interaction, slowest
        // API response, API calls, API failures and uncaught errors. Zero means
        // no observation for that timing (including an unsupported browser).
        let load = 0, paint = 0;
        if (!navigationSent && document.readyState === "complete") {
          load = bucket(performance.getEntriesByType("navigation")[0]?.loadEventEnd);
          paint = bucket(performance.getEntriesByName("first-contentful-paint", "paint")[0]?.startTime);
          navigationSent = true;
        }
        if (!(load || paint || interaction || calls || errors)) return;
        headers["x-sc-workspace-sample"] = [1, load, paint, interaction, slowest, calls, failed, errors].join(".");
        next = performance.now() + 60000;
        interaction = slowest = calls = failed = errors = 0;
      },
    };
  }
  const realFetch = window.fetch.bind(window);
  const requestSignal = (input, init) => init?.signal === undefined ? input?.signal : init.signal;
  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input && input.url) || "";
    const own = !!url && new URL(url, location.origin).origin === location.origin;
    const path = own ? new URL(url, location.origin).pathname : "";
    const protectedCall = /^\/api\/(?:db\/|admin\/|rota\/|staff-orders\/|wholesale\/|assets(?:\/|$))/.test(path) ||
      /^\/api\/auth\/(?:pin|people|team|notifications\/seen)$/.test(path) || /^\/api\/auth\/passkeys(?:$|\/(?!login\/))/.test(path);
    if (protectedCall && sessionIdentity) {
      if (!(await ensureSession())) throw sessionError();
      init = Object.assign({}, init);
      const headers = new Headers(init.headers || (typeof input !== "string" && input.headers) || {});
      for (const [key, value] of Object.entries(sessionHeaders())) if (!headers.has(key)) headers.set(key, value);
      if (init.method === "PATCH" && /^\/api\/(?:admin\/wholesale|staff-orders)\/orders\/WS-[A-F0-9]{32}$/.test(path) &&
          typeof init.body === "string" && !headers.has("idempotency-key") && window.crypto?.subtle) {
        const before = sessionGeneration;
        headers.set("idempotency-key", await orderKey(path, init.body, before));
        if (before !== sessionGeneration || !sessionIdentity) throw sessionError();
      }
      init.headers = headers;
    }
    const generation = sessionGeneration;
    // The device's own clock goes with requests to the site, so the server can flag a device that's far out.
    if (own) { init = Object.assign({}, init); const h = new Headers(init.headers || (typeof input !== "string" && input.headers) || {}); h.set("x-device-time", String(RealDate.now())); init.headers = h; }
    const t0 = RealDate.now();
    const send = /^\/api\/auth\/(?:me|logout)$/.test(path) ? authRequest : realFetch;
    const sessionRead = path === "/api/auth/me" || path === "/api/wholesale/session";
    const signal = requestSignal(input, init);
    const observed = protectedCall && metrics, started = observed && performance.now();
    const finish = protectedCall && samples ? timer(/^(GET|HEAD)$/i.test(init?.method || input?.method || "GET") ? "read" : "write") : null;
    let res;
    try {
      res = await (sessionRead ? readSession(input, init, send) : send(input, init));
    } catch (error) {
      if (observed && !signal?.aborted && error?.name !== "AbortError") observed.api(performance.now() - started, true);
      throw error;
    }
    if (!signal?.aborted && (res.ok || res.status === 304)) finish?.();
    if (observed && !signal?.aborted) observed.api(performance.now() - started, res.status >= 400);
    // A response can arrive after its caller aborts. Check before applying session effects.
    signal?.throwIfAborted();
    if (path === "/api/auth/me" && res.ok) {
      const me = await res.clone().json().catch(() => null);
      signal?.throwIfAborted();
      rememberCookieDomain(me && me.cookieDomain);
    }
    if (protectedCall && sessionIdentity) {
      if (res.status === 401) invalidateSession(true);
      if (res.status === 409) {
        const conflict = await res.clone().json().catch(() => null);
        signal?.throwIfAborted();
        if (conflict?.code === "session_changed") invalidateSession();
      }
      if ((sessionCheck || sessionLocked || generation !== sessionGeneration) && !(await ensureSession())) throw sessionError();
      requireReplySession();
      signal?.throwIfAborted();
    }
    if (/^\/api\/auth\/(?:login|switch|change|setup|recover|logout)$/.test(path) && res.ok) notifyAuthChange();
    if (/^\/api\/wholesale\/auth\/(?:login|change-password|invite|logout)$/.test(path) && res.ok) notifyAuthChange();
    // Only from answers the browser never keeps (no-store, the API): a kept file comes back instantly with the time
    // it was first fetched, which would win as the quickest reading and put the page on an earlier day.
    const fresh = own && /no-store/i.test(res.headers.get("cache-control") || "");
    const t1 = RealDate.now(), server = fresh ? Number(res.headers.get("x-now")) : NaN;
    if (Number.isFinite(server) && server > 0) {
      // The quickest round trips give the best reading; take a new one at least every 10 minutes regardless.
      const rtt = t1 - t0;
      if (rtt <= bestRtt * 1.5 || t1 - learnedAt > 600000) {
        const was = offset;
        offset = server - (t0 + t1) / 2; bestRtt = Math.min(bestRtt, rtt); learnedAt = t1;
        try { localStorage.setItem("sc.clock", JSON.stringify({ offset })); } catch (e) {}
        // A change of more than a minute (the first reading on a device that's out): pages re-check the date.
        if (Math.abs(offset - was) > 60000) dispatchEvent(new Event("sc-clock"));
      }
    }
    return protectedCall && sessionIdentity ? guardResponse(res, generation) : res;
  };
  /** How far this device's own clock is from the server's, in ms (positive: the device is slow). */
  const clockOffset = () => offset;

  /* ---------- the page ---------- */

  const $ = (s, root = document) => root.querySelector(s);

  // An element, safely: text goes in as text, on* entries become event listeners, true/false/null attributes are
  // set empty or left out. Children may be nodes, strings or arrays of them; null and false are left out.
  const el = (t, a = {}, ...kids) => {
    const e = document.createElement(t);
    for (const [k, v] of Object.entries(a)) {
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k.startsWith("on") && typeof v === "function") e.addEventListener(k.slice(2), v);
      else if (k === "value") e.value = v;
      else if (v !== false && v != null) e.setAttribute(k, v === true ? "" : v);
    }
    for (const k of kids.flat()) if (k != null && k !== false) e.append(k);
    return e;
  };

  // Children for the native append/replaceChildren, which would write null as the text "null": leaves out null and false.
  const kids = (...a) => a.filter((k) => k != null && k !== false);

  // The whole displayed date opens its native chooser. Keyboard users can still edit the date in place.
  document.addEventListener("click", event => {
    const input = event.target;
    if (!event.detail || !input.matches?.("[data-calendar-field] input[type=date]") || !input.showPicker) return;
    try { input.showPicker(); } catch { /* Keep native input behavior when the browser handles the picker itself. */ }
  });

  // A 24×24 line icon from its SVG path(s).
  const svgi = (d) => { const n = document.createElementNS("http://www.w3.org/2000/svg", "svg"); n.setAttribute("viewBox", "0 0 24 24"); n.setAttribute("class", "i"); n.setAttribute("aria-hidden", "true"); n.innerHTML = d; return n; };

  // "Alex Brown" -> "AB" (an avatar's letters).
  const initials = (n) => String(n || "?").split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join("").toUpperCase();

  // A short message in #toast. With an action (e.g. ["Undo", fn]) it stays longer and shows a button. ms: how long a
  // message without an action stays. actionMs: how long one with an action does.
  let toastTimer;
  function makeToast(ms = 3200, actionMs = 7000) {
    return function toast(m, action) {
      const t = $("#toast");
      const hide = () => { clearTimeout(toastTimer); t.hidden = true; };
      const button = action ? el("button", {
        type: "button",
        onclick: () => { hide(); action[1](); },
      }, action[0]) : null;
      const schedule = () => {
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
          if (button && (button === document.activeElement || (matchMedia("(any-hover: hover)").matches && button.matches(":hover")))) return;
          hide();
        }, action ? actionMs : ms);
      };
      if (button) {
        // Give the user time to activate Undo. Start its timeout afresh when they move away.
        const resume = () => { if (!t.hidden && t.contains(button)) schedule(); };
        button.addEventListener("blur", resume);
        button.addEventListener("pointerleave", resume);
      }
      t.replaceChildren(el("span", { text: m }), button || "");
      t.hidden = false;
      playReveal(t, "sc-toast-reveal", [{ opacity: .55, translate: "0 4px" }, { opacity: 1, translate: "0 0" }], 180);
      schedule();
    };
  }


  // Neutral shapes contain no cached names, balances or other customer/employee data.
  function skeleton({ kind = "list", rows = 3, label = "Loading…" } = {}) {
    const bar = cls => el("span", { class: "sc-sk-bar " + cls });
    const shapes = el("div", { class: "sc-sk-shapes", "aria-hidden": "true" });
    for (let i = 0; i < Math.max(1, Math.min(rows, 8)); i++) {
      shapes.append(el("div", { class: "sc-sk-card" },
        kind === "products" ? bar("sc-sk-photo") : kind === "calendar" ? el("div", { class: "sc-sk-week" }, ...Array.from({ length: 7 }, () => bar(""))) : bar("sc-sk-icon"),
        el("div", { class: "sc-sk-copy" }, bar("sc-sk-title"), bar("sc-sk-line"), bar("sc-sk-short"))));
    }
    return el("div", { class: "sc-skeleton sc-skeleton-" + kind, role: "status", "aria-label": label },
      el("span", { class: "sc-sr-only", text: label }), shapes);
  }

  // Only deliberate navigation/first results reveal. Background updates never animate a whole list.
  const reducedMotionQuery = "(prefers-reduced-motion: reduce)";
  const motionPreference = matchMedia(reducedMotionQuery), reveals = new Set(), revealFor = new WeakMap();
  const staffMotion = document.documentElement.hasAttribute("data-sc-staff");
  const motionLocked = () => document.documentElement.matches("[data-sc-session-locked], [data-orders-locked]");
  // Re-read before starting a reveal. WebKit can update a retained media query list after the action runs.
  const prefersReducedMotion = () => matchMedia(reducedMotionQuery).matches;
  function stopReveals() { for (const animation of reveals) animation.cancel(); reveals.clear(); }
  motionPreference.addEventListener("change", event => { if (event.matches) stopReveals(); });
  new MutationObserver(() => { if (motionLocked()) stopReveals(); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ["data-sc-session-locked", "data-orders-locked"] });
  function playReveal(node, id, frames, duration) {
    if (!node?.animate || document.hidden || motionLocked() || prefersReducedMotion()) return;
    revealFor.get(node)?.cancel();
    const animation = node.animate(frames, { duration, easing: "cubic-bezier(.22,1,.36,1)" });
    animation.id = id;
    revealFor.set(node, animation);
    reveals.add(animation);
    animation.finished.then(() => reveals.delete(animation), () => reveals.delete(animation));
  }
  function reveal(node, { offset = staffMotion ? 8 : 6 } = {}) {
    const frames = [{ opacity: staffMotion ? .55 : .25, translate: `0 ${offset}px` }];
    if (staffMotion) frames.push({ opacity: 1, offset: .72 });
    frames.push({ opacity: 1, translate: "0 0" });
    playReveal(node, "sc-reveal", frames, staffMotion ? 240 : 220);
  }

  // A thumb follows the existing selection. It never changes what is selected or how it receives focus.
  if (staffMotion && typeof ResizeObserver === "function") {
    const slider = "[data-sc-slider]";
    const choices = "button, a[href], [role=tab], [role=menuitemradio]";
    const selected = '[aria-pressed="true"], [aria-selected="true"], [aria-current="page"], [aria-current="location"], [aria-checked="true"], .on';
    const forcedColors = matchMedia("(forced-colors: active)");
    let groups = new Map(), frame = 0;
    const schedule = () => { if (!frame) frame = requestAnimationFrame(sync); };
    const sizes = new ResizeObserver(schedule);
    function measure(group) {
      if (forcedColors.matches || !group.getClientRects().length) return null;
      const buttons = [...group.children].filter(node => node.matches(choices) && node.getClientRects().length);
      const active = buttons.filter(node => node.matches(selected));
      if (active.length !== 1) return null;
      const button = active[0];
      return {
        index: buttons.indexOf(button), count: buttons.length,
        box: [button.offsetLeft, button.offsetTop, button.offsetWidth, button.offsetHeight],
      };
    }
    function position(group, box) {
      for (const [index, property] of ["x", "y", "width", "height"].entries()) {
        group.style.setProperty("--sc-slider-" + property, box[index] + "px");
      }
    }
    function sync() {
      frame = 0;
      const replacements = new Map([...groups].filter(([group, state]) => state && !group.isConnected && group.dataset.scSlider)
        .map(([group, state]) => [group.dataset.scSlider, state]));
      const measured = new Map([...document.querySelectorAll(slider)].map(group => [group, measure(group)]));
      const animate = !motionLocked() && !prefersReducedMotion();
      for (const group of groups.keys()) if (!measured.has(group)) sizes.unobserve(group);
      for (const [group, state] of measured) {
        const mounted = groups.has(group);
        if (!mounted) sizes.observe(group);
        const previous = mounted ? groups.get(group) : replacements.get(group.dataset.scSlider);
        if (!state) { group.removeAttribute("data-sc-slider-ready"); group.removeAttribute("data-sc-slider-moving"); continue; }
        const moving = animate && previous?.count === state.count && previous.index !== state.index;
        if (mounted && previous?.box.every((value, index) => value === state.box[index])) continue;
        if (moving && !mounted) {
          position(group, previous.box);
          group.setAttribute("data-sc-slider-ready", "");
          requestAnimationFrame(() => {
            if (groups.get(group) !== state) return;
            group.toggleAttribute("data-sc-slider-moving", !motionLocked() && !prefersReducedMotion());
            position(group, state.box);
          });
        } else {
          group.toggleAttribute("data-sc-slider-moving", moving);
          position(group, state.box);
          group.setAttribute("data-sc-slider-ready", "");
        }
      }
      groups = measured;
    }
    function containsSlider(node) {
      return node.nodeType === 1 && (node.matches(slider) || node.querySelector(slider));
    }
    new MutationObserver(records => {
      if (records.some(record => record.target.closest?.(slider) ||
        record.attributeName === "data-sc-slider" ||
        [...record.addedNodes, ...record.removedNodes].some(containsSlider))) schedule();
    }).observe(document.documentElement, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ["aria-pressed", "aria-selected", "aria-current", "aria-checked", "class", "data-sc-slider", "hidden"],
    });
    forcedColors.addEventListener("change", schedule);
    document.fonts?.ready.then(schedule);
    schedule();
  }

  /* ---------- dates in Europe/London (YYYY-MM-DD; arithmetic in UTC so daylight saving never shifts a day) ---------- */

  const dOf = (s) => new Date(s + "T12:00:00Z");
  const isoOf = (d) => d.toISOString().slice(0, 10);
  const addDays = (s, n) => { const d = dOf(s); d.setUTCDate(d.getUTCDate() + n); return isoOf(d); };
  const dow = (s) => (dOf(s).getUTCDay() + 6) % 7; // Monday 0 … Sunday 6
  const monday = (s) => addDays(s, -dow(s));
  const londonDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });
  const londonTime = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const londonToday = () => londonDate.format(new Date());
  const londonNow = () => londonTime.format(new Date());

  // A partial or redirected response cannot confirm a write. In particular, keep
  // identity errors raised while reading the body instead of returning an empty result.
  async function apiBody(response, method) {
    let body;
    try { body = await response.json(); }
    catch (error) {
      if (error.name === "AbortError" || error.code === "session_changed" || error.code === "session_unverified") throw error;
    }
    if (!response.redirected && body && typeof body === "object" && !Array.isArray(body)) return body;
    if (!response.ok && response.type !== "opaqueredirect") return {};
    throw Object.assign(new Error(method === "GET"
      ? "The response was incomplete. Reload and try again."
      : "Couldn’t confirm the change. Check the latest record before trying again."), {code:"unconfirmed_response"});
  }

  /* ---------- the session ---------- */

  // To the sign-in page, coming back to `next` (by default, here) once signed in.
  function goSignIn(next = location.pathname + location.search + location.hash) {
    location.replace("/signin?next=" + encodeURIComponent(next));
  }
  // Identity is immutable account ID + current role, never the display name used for diary attribution.
  const SESSION_EVENT = "sc.session.event", LOGOUT_KEY = "sc.logout.pending", PREFIX = document.documentElement?.dataset?.cookiePrefix || "" /* staging only */, LOGOUT_COOKIE = PREFIX + "sfbb_logout_pending";
  let sessionIdentity = null, sessionLocked = false, sessionInvalid = false, sessionGeneration = 0;
  let sessionCheck = null, sessionCheckedAt = 0, sessionEnabled = false, sessionSignedOut = goSignIn, logoutTask = null, cookieDomain = "";
  const sessionClearers = new Set(), sessionWaiters = new Set();
  let startupTask = null, wakeStartup = null, retryTimer = null, retryAttempt = 0, resumeTimer = null;
  let proofTimer = null, proofStartedAt = -Infinity, firstHeartbeat = true;
  const PROOF_MS = 15000;
  let sessionRetryAt = 0;
  let quietResume = false, sessionAway = false, indicatorTimer = null;
  let sessionScope = "staff";
  let switchDestination = null;
  const sessionUrl = () => sessionScope === "wholesale" ? "/api/wholesale/session" : "/api/auth/me";
  const sessionData = raw => sessionScope === "wholesale" ? { ...raw, user: Object.hasOwn(raw || {}, "user") ? raw.user : raw?.me ?? null } : raw;
  async function authRequest(input, init = {}) {
    const controller = new AbortController(), outer = requestSignal(input, init);
    const abort = () => controller.abort();
    if (outer?.aborted) abort(); else outer?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, 10000);
    try {
      const response = await realFetch(input, { ...init, signal: controller.signal });
      await response.clone().arrayBuffer(); // Bound the whole reply, including a stalled response body.
      return response;
    } finally { clearTimeout(timeout); outer?.removeEventListener("abort", abort); }
  }
  const sessionRetryRemaining = () => Math.max(0, Math.ceil(sessionRetryAt - performance.now()));
  function sessionRetryTimeout(attempt) {
    const backoff = Math.min(1000 * 2 ** attempt, 15000);
    return Math.min(2_147_483_647, Math.max(sessionRetryRemaining(), backoff + Math.random() * backoff / 4));
  }
  async function readSession(input, init, send = authRequest) {
    // Bootstrap, identity proofs and the staff navigation read share the same server limit.
    if (sessionRetryRemaining()) throw sessionError();
    const proof = input === "/api/auth/me" && init?.headers?.["x-sc-session-check"] === "1";
    if (proof && metrics) try {
      if (privateBrowsingSignal()) stopMetrics();
      else metrics.attach(init.headers);
    } catch { /* A sample must never block a session check. */ }
    const response = await send(input, init);
    requestSignal(input, init)?.throwIfAborted();
    if (proof) try {
      if (!sessionInvalid && response.ok && response.headers.get("x-sc-workspace-metrics") === "1" && !privateBrowsingSignal()) {
        metrics ||= workspaceMetrics();
      } else stopMetrics();
    } catch { /* Monitoring is optional. */ }
    if (response.status === 429 || response.status === 503) {
      const delay = retryAfterMs(response);
      if (delay > 0) sessionRetryAt = Math.max(sessionRetryAt, performance.now() + delay);
    }
    return response;
  }
  function requireReplySession() {
    if (sessionInvalid || sessionLocked || sessionAway) throw sessionError();
    // A sibling tab can set the sign-out marker before its event reaches this tab.
    // Check it at both release points, including when a previously cloned body finishes.
    if (logoutIntent()) { finishLogout(); throw sessionError(); }
  }
  function guardResponse(response, generation) {
    for (const method of ["json", "text", "blob", "arrayBuffer", "bytes", "formData"]) {
      if (typeof response[method] !== "function") continue;
      const read = response[method].bind(response);
      Object.defineProperty(response, method, { value: async (...args) => {
        const result = await read(...args);
        if ((sessionCheck || sessionLocked || generation !== sessionGeneration) && !(await ensureSession())) throw sessionError();
        requireReplySession();
        return result;
      } });
    }
    const clone = response.clone.bind(response);
    Object.defineProperty(response, "clone", { value: () => guardResponse(clone(), generation) });
    return response;
  }
  function rememberCookieDomain(domain) {
    if (typeof domain === "string" && (domain === "" || location.hostname === domain || location.hostname.endsWith("." + domain))) cookieDomain = domain;
  }
  // Brokered staff credentials are host-only. Only a one-bit, per-session
  // cancellation flag is shared, so sibling sites never receive the owner ID.
  let logoutScope = null;
  function rememberLogoutScope(scope) {
    logoutScope = null;
    if (location.protocol !== "https:" || !scope || typeof scope.domain !== "string" ||
        !/^[a-z0-9.-]+$/.test(scope.domain) || !/^[a-f0-9]{64}$/.test(scope.tag) ||
        (location.hostname !== scope.domain && !location.hostname.endsWith("." + scope.domain))) return;
    cookieDomain = "";
    logoutScope = { domain: scope.domain, tag: scope.tag, name: PREFIX + "sfbb_end_" + scope.tag };
  }
  function sharedLogoutPending() {
    return logoutScope && document.cookie.split(";").some(part => part.trim() === logoutScope.name + "=1");
  }
  function logoutIntent() {
    // A customer's host-only identity is separate from any pending staff-domain sign-out.
    if (sessionScope === "wholesale" && sessionIdentity?.role === "wholesale") return "";
    if (sharedLogoutPending()) return sessionIdentity?.id || "1";
    const cookie = document.cookie.match("(?:^|;\\s*)" + LOGOUT_COOKIE + "=([^;]*)");
    if (cookie) { try { return decodeURIComponent(cookie[1]) || "1"; } catch (_) { return "1"; } }
    try { return localStorage.getItem(LOGOUT_KEY) || ""; } catch (_) { return ""; }
  }
  function setLogoutIntent(value, confirmed = true) {
    try { if (value) localStorage.setItem(LOGOUT_KEY, value); else localStorage.removeItem(LOGOUT_KEY); } catch (_) {}
    const attrs = "; Path=/; SameSite=Lax" + (location.protocol === "https:" ? "; Secure" : "");
    if (logoutScope && (value || confirmed)) {
      document.cookie = logoutScope.name + (value ? "=1" : "=") + attrs +
        "; Domain=" + logoutScope.domain + "; Max-Age=" + (value ? "2592000" : "0");
    }
    if (logoutScope) return;
    if (cookieDomain) document.cookie = LOGOUT_COOKIE + "=; Max-Age=0" + attrs;
    document.cookie = LOGOUT_COOKIE + "=" + encodeURIComponent(value) + attrs + (cookieDomain ? "; Domain=" + cookieDomain : "") + "; Max-Age=" + (value ? "2592000" : "0");
  }
  const sessionError = () => Object.assign(new Error(sessionInvalid ? "The signed-in account changed. Reload to continue." : "Verify your sign-in before continuing."), { code: sessionInvalid ? "session_changed" : "session_unverified" });
  function loadingView(message = "Loading…") {
    if (!document.getElementById("sc-loader-style")) {
      const style = el("style", { id: "sc-loader-style" });
      style.textContent = 'html[data-sc-session-locked] body>:not(#sc-session-shield),html[data-sc-session-locked] body>:not(#sc-session-shield) *{visibility:hidden!important;pointer-events:none!important}#sc-session-shield{box-sizing:border-box;position:fixed;inset:0;z-index:2147483647;margin:0;width:100vw;max-width:none;height:100dvh;max-height:none;border:0;border-radius:0;display:grid;place-content:center;justify-items:center;gap:20px;padding:32px;text-align:center;background:var(--bg,var(--sc-page,#edf1f6));color:var(--fg,var(--sc-text,#17212f));font:16px system-ui}#sc-session-shield[data-quiet] .sc-loading{visibility:hidden}#sc-session-shield[hidden],#sc-session-shield button[hidden]{display:none}@media(prefers-color-scheme:dark){#sc-session-shield{background:var(--bg,var(--sc-page,#05070b));color:var(--fg,var(--sc-text,#f0f3f8))}}';
      document.head.append(style);
    }
    return el("div", { class: "sc-loading" }, el("span", { class: "sc-loading-logo", role: "img", "aria-label": "Strangers Coffee" }), el("span", { class: "sc-loading-track", "aria-hidden": "true" }), el("p", { "data-loading-message": "" }, message));
  }
  function retrySession() {
    if (!sessionIdentity && wakeStartup) { wakeStartup(); return; }
    if (logoutIntent()) return finishLogout();
    return ensureSession({ force: true });
  }
  function sessionShield(message = "Checking your sign-in…", error = false, quiet = false) {
    if (!sessionEnabled) return;
    clearTimeout(proofTimer);
    sessionLocked = true; sessionGeneration++;
    document.documentElement.setAttribute("data-sc-session-locked", "");
    dispatchEvent(new Event("sc:session-locked"));
    let box = document.getElementById("sc-session-shield");
    if (!box && document.body) {
      box = el("dialog", { id: "sc-session-shield", role: "status", "aria-live": "polite" }, loadingView(message), el("button", { type: "button", onclick: retrySession, hidden: true }, "Try again"));
      box.addEventListener("cancel", event => event.preventDefault());
      document.body.prepend(box); // Tab carries on from here once it closes: from the end of the page it would leave the page, which locks it again
    }
    if (box) {
      box.toggleAttribute("data-quiet", quiet);
      box.hidden = false; if (!box.open) box.showModal(); box.dataset.phase = error ? "error" : "checking";
      box.setAttribute("aria-busy", String(!error));
      box.querySelector("[data-loading-message]").textContent = message;
      box.querySelector("button").hidden = !error;
    }
  }
  function waitForVerification() { return new Promise(resolve => sessionWaiters.add(resolve)); }
  function settleSessionWaiters(value) { for (const resolve of sessionWaiters) resolve(value); sessionWaiters.clear(); }
  function showSessionRecovery() {
    if (sessionRetryRemaining()) sessionShield("Sign-in is temporarily unavailable. Retrying automatically…");
    else sessionShield("Couldn't verify your sign-in. Reconnect, then try again.", true);
  }
  function scheduleSessionRetry() {
    if (retryTimer !== null || sessionInvalid || !sessionLocked || sessionAway || document.hidden || navigator.onLine === false || logoutIntent()) return;
    retryTimer = setTimeout(() => { retryTimer = null; if (!document.hidden) ensureSession({ force: true }); }, sessionRetryTimeout(retryAttempt++));
  }
  function unlockSession() {
    if (sessionInvalid || sessionAway || logoutIntent()) return;
    clearTimeout(indicatorTimer); indicatorTimer = null;
    clearTimeout(retryTimer); retryTimer = null; retryAttempt = 0;
    sessionLocked = false; document.documentElement.removeAttribute("data-sc-session-locked");
    const box = document.getElementById("sc-session-shield"); if (box) { if (box.open) box.close(); box.hidden = true; }
    settleSessionWaiters(true);
  }
  // A successful tab-local proof moves the next heartbeat. A page timer started before sign-in
  // would otherwise make another /me call even moments after a forced check or a wake-up.
  function scheduleProof() {
    clearTimeout(proofTimer);
    if (!sessionIdentity || sessionAway || sessionInvalid || sessionLocked) return;
    const spread = firstHeartbeat ? Math.random() * 2000 : 0;
    firstHeartbeat = false;
    proofTimer = setTimeout(() => {
      if (document.hidden || sessionAway || sessionInvalid) return;
      if (logoutIntent()) finishLogout();
      else ensureSession({ force: true });
    }, PROOF_MS - spread);
  }
  function invalidateSession(signedOut = false, navigate = true) {
    if (sessionInvalid) return false;
    sessionShield(signedOut ? "Signed out. Opening sign-in…" : "Your sign-in changed. Reloading…"); sessionInvalid = true;
    clearTimeout(retryTimer); clearTimeout(resumeTimer); clearTimeout(indicatorTimer); settleSessionWaiters(false); wakeStartup?.();
    for (const dialog of document.querySelectorAll("dialog[open]:not(#sc-session-shield)")) try { dialog.close(); } catch (_) {}
    for (const clear of sessionClearers) try { clear(); } catch (_) {}
    dispatchEvent(new CustomEvent("sc:session-invalid"));
    if (navigate) {
      if (signedOut) sessionSignedOut();
      else if (switchDestination) location.replace(switchDestination);
      else location.reload();
    }
    return true;
  }
  async function bindSession(user, { clear } = {}) {
    sessionEnabled = true;
    if (typeof clear === "function") sessionClearers.add(clear);
    if (!user || typeof user.id !== "string" || typeof user.role !== "string") { invalidateSession(true); return false; }
    if (sessionIdentity && (sessionIdentity.id !== user.id || sessionIdentity.role !== user.role)) { invalidateSession(); return false; }
    if (sessionInvalid) return false;
    sessionIdentity = { id: user.id, role: user.role }; sessionCheckedAt = 0;
    sessionShield();
    if (logoutIntent()) { sessionShield("Finishing sign out…"); finishLogout(); return false; }
    // A transient proof failure keeps startup pending. A successful retry resumes this same bootstrap.
    const verified = waitForVerification();
    ensureSession({ force: true });
    return verified; // The startup reply may predate a switch; no render or queue load before fresh proof.
  }
  async function startSession({ clear, scope = "staff" } = {}) {
    if (!startupTask) sessionScope = scope === "wholesale" ? "wholesale" : "staff";
    if (sessionInvalid) return null;
    if (typeof clear === "function") sessionClearers.add(clear);
    sessionEnabled = true;
    if (!startupTask) startupTask = (async () => {
      for (let attempt = 0; !sessionInvalid; attempt++) {
        sessionShield();
        try {
          const response = await fetch(sessionUrl(), { cache: "no-store" });
          if (response.status === 401) { invalidateSession(true); return null; }
          if (!response.ok) throw new Error();
          const me = sessionData(await response.json());
          if (!me || !("user" in me)) throw new Error();
          if (me.user === null) { invalidateSession(true); return null; }
          if (!me.user || typeof me.user.id !== "string" || typeof me.user.role !== "string") throw new Error();
          return await bindSession(me.user, { clear }) ? me : null;
        } catch (_) {
          if (sessionInvalid) return null;
          showSessionRecovery();
          await new Promise(resolve => {
            const timer = setTimeout(finish, sessionRetryTimeout(attempt));
            function finish() { clearTimeout(timer); if (wakeStartup === wake) wakeStartup = null; resolve(); }
            function wake() { if (sessionInvalid || !sessionRetryRemaining()) finish(); }
            wakeStartup = wake;
          });
        }
      }
      return null;
    })();
    const me = await startupTask;
    return me && await ensureSession() ? me : null; // Never release cached bootstrap metadata after a switch or failed logout.
  }
  function sessionHeaders() { return sessionIdentity ? (sessionScope === "wholesale" ? { "x-expected-ordering-id": sessionIdentity.id, "x-expected-ordering-role": sessionIdentity.role } : { "x-expected-user-id": sessionIdentity.id, "x-expected-user-role": sessionIdentity.role }) : {}; }
  async function ensureSession({ force = false, afterPending = false } = {}) {
    if (!sessionEnabled || !sessionIdentity) return !sessionInvalid && !logoutIntent();
    if (sessionInvalid) return false;
    if (sharedLogoutPending()) { finishLogout(); return false; }
    if (logoutIntent()) return false;
    if (sessionCheck) {
      if (!afterPending) return sessionCheck;
      // A view consuming an early private reply needs a proof begun at this boundary.
      return await sessionCheck && ensureSession({ force: true });
    }
    if (sessionAway) return waitForVerification();
    // Use both clocks. A device can sleep with performance.now() suspended or have its wall clock reset.
    const age = RealDate.now() - sessionCheckedAt;
    if (!force && !sessionLocked && age >= 0 && age < PROOF_MS && performance.now() - proofStartedAt < PROOF_MS) return true;
    if (sessionRetryRemaining()) { showSessionRecovery(); scheduleSessionRetry(); return false; }
    clearTimeout(retryTimer); retryTimer = null;
    if (sessionLocked && document.getElementById("sc-session-shield")?.dataset.phase === "error") sessionShield();
    sessionCheck = (async () => {
      try {
        for (;;) {
          if (sessionInvalid || logoutIntent()) return false;
          if (sessionAway) return waitForVerification();
          const generation = sessionGeneration;
          const checkOrders = sessionScope === "staff" && /^\/orders(?:\/|$)/.test(location.pathname);
          let response, me;
          try {
            const headers = { "x-sc-session-check": "1" };
            if (checkOrders) headers["x-sc-order-access"] = "1";
            response = await readSession(sessionUrl(), { cache: "no-store", headers });
            if (response.ok) me = sessionData(await response.json());
          } catch (error) {
            if (generation !== sessionGeneration) continue;
            throw error;
          }
          // A switch/focus event during this request makes even an error from the old check obsolete.
          if (generation !== sessionGeneration) continue;
          if (response.status === 401) { invalidateSession(true); return false; }
          if (!response.ok) throw new Error();
          rememberCookieDomain(me.cookieDomain);
          if (!me.user) { invalidateSession(true); return false; }
          if (me.user.id !== sessionIdentity.id || me.user.role !== sessionIdentity.role) { invalidateSession(); return false; }
          rememberLogoutScope(me.logoutScope);
          if (sharedLogoutPending()) { finishLogout(); return false; }
          // A stale response, a different person, or an older server without this signal
          // must never extend the Orders grant. Consume denials before uncovering the tab.
          const access = checkOrders && response.headers.get("x-sc-order-access");
          if (access === "1" || access === "0") dispatchEvent(new CustomEvent("sc:order-access", { detail: access === "1" }));
          sessionCheckedAt = RealDate.now(); proofStartedAt = performance.now();
          unlockSession(); scheduleProof(); return !sessionInvalid && !logoutIntent();
        }
      } catch (_) { if (!sessionInvalid) { showSessionRecovery(); scheduleSessionRetry(); } return false; }
      finally { sessionCheck = null; }
    })();
    return sessionCheck;
  }
  function notifyAuthChange() {
    try { localStorage.setItem(SESSION_EVENT, JSON.stringify({ nonce: Math.random().toString(36).slice(2), at: RealDate.now() })); } catch (_) {}
    if (sessionIdentity && !sessionInvalid) { sessionShield(); if (!logoutIntent()) ensureSession({ force: true }); }
  }
  // Orders requires its own access. If a concurrent proof observes the new cookie before
  // the switch response finishes, both paths must leave for the new person's Kitchen Diary.
  async function switchStaffAccount(id, pin, signal) {
    const me = await startSession();
    if (sessionScope !== "staff" || !me?.quickSwitch || !me.links?.diary || signal.aborted) throw sessionError();
    const destination = me.links.diary;
    switchDestination = destination;
    try {
      const response = await authRequest("/api/auth/switch", {
        method: "POST", headers: { ...sessionHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ id, pin }), signal,
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(result.message || "Couldn’t switch person. Try again.");
      }
      const leaving = invalidateSession(false, false);
      notifyAuthChange(); // Broadcast after clearing the old workspace; never start another local identity check.
      if (leaving) location.replace(destination);
    } catch (error) {
      // A timeout may occur after the cookie has changed. Retain the safe landing until proven otherwise.
      if (await ensureSession({ force: true })) switchDestination = null;
      throw error;
    }
  }
  async function finishLogout() {
    if (logoutTask) return logoutTask;
    sessionEnabled = true; sessionShield("Finishing sign out…");
    logoutTask = (async () => {
      try {
        const owner = logoutIntent();
        const headers = owner && owner !== "1" ? { "x-expected-user-id": owner } : {};
        if (logoutScope) headers["x-expected-logout-tag"] = logoutScope.tag;
        const response = await authRequest("/api/auth/logout", { method: "POST", headers });
        const changed = response.status === 409 && (await response.clone().json().catch(() => null))?.code === "session_changed";
        if (!response.ok && !changed) throw new Error();
        setLogoutIntent("", !changed);
        const leaving = invalidateSession(true, false); // Clear locally before broadcasting; never start another local /me check.
        notifyAuthChange();
        if (leaving) location.replace("/signin");
        return true;
      } catch (_) { sessionShield("Sign out hasn't finished. Reconnect, then try again. Your screen is protected.", true); return false; }
      finally { logoutTask = null; }
    })();
    return logoutTask;
  }
  async function signOut() {
    setLogoutIntent(sessionIdentity?.id || "1"); notifyAuthChange(); return finishLogout();
  }
  // Shield before a browser saves/restores an old page; no private cache is shown until ID and role are verified.
  function recheckOnPageshow(signedOut, options = {}) {
    quietResume = options.quietResume === true;
    sessionEnabled = true; sessionSignedOut = signedOut || goSignIn; sessionShield();
  }
  let plannerFocusTransfer = false;
  function pauseSession() {
    plannerFocusTransfer = false;
    if (!sessionEnabled || sessionInvalid) return;
    // A pending reply or heartbeat must never uncover a suspended page, even in workspaces
    // that show the progress indicator immediately (Diary, Rota, Orders and Wholesale).
    sessionAway = true;
    if (!sessionIdentity) return;
    clearTimeout(indicatorTimer); indicatorTimer = null;
    clearTimeout(resumeTimer);
    sessionShield(undefined, false, quietResume && sessionCheckedAt > 0 && !logoutIntent());
  }
  const resumeSession = (quiet = false) => {
    if (!sessionEnabled || sessionInvalid) return;
    if (!sessionIdentity) { wakeStartup?.(); return; }
    // Invalidate every activation immediately, even if an earlier proof is still in flight.
    // Start the request after a burst of focus/pageshow/visibility events has settled.
    const shield = document.getElementById("sc-session-shield");
    const deferIndicator = quiet && quietResume && sessionCheckedAt > 0 && !logoutIntent() &&
      (!sessionLocked || shield?.hasAttribute("data-quiet"));
    sessionShield(undefined, false, deferIndicator); clearTimeout(resumeTimer);
    if (document.hidden || sessionAway) return;
    // The modal already conceals the entire page. Only the busy indicator waits for a slow check.
    if (deferIndicator && indicatorTimer === null) indicatorTimer = setTimeout(() => {
      indicatorTimer = null; shield?.removeAttribute("data-quiet");
    }, 250);
    resumeTimer = setTimeout(() => { resumeTimer = null; if (logoutIntent()) finishLogout(); else ensureSession({ force: true }); }, 0);
  };
  function activateSession() {
    if (document.hidden) { pauseSession(); return; }
    sessionAway = false;
    resumeSession(true);
  }
  function checkVisibleSession() {
    if (document.hidden || (quietResume && !document.hasFocus())) pauseSession();
    else activateSession();
  }
  // Other origins do not share localStorage events. Supported browsers
  // shield immediately. Focus, access checks and proofs cover other clients.
  window.cookieStore?.addEventListener?.("change", () => {
    if (sessionIdentity && !sessionInvalid && !logoutTask && sharedLogoutPending()) finishLogout();
  });
  addEventListener("pagehide", pauseSession);
  document.addEventListener("freeze", pauseSession);
  document.addEventListener("resume", checkVisibleSession);
  // Moving focus between the Admin shell and its own planner is still the
  // same active tab. A real tab or window blur must shield both documents.
  const adminPlanner = () => {
    if (typeof location === "undefined" || location.pathname !== "/admin/rota-planner" || typeof parent === "undefined" || parent === window) return false;
    try { return window.frameElement?.id === "psPlannerFrame" && parent.location.origin === location.origin; }
    catch { return false; }
  };
  addEventListener("blur", event => {
    if (event.target !== window) return;
    if (event.isTrusted && !document.hidden) {
      if ((document.activeElement?.id === "psPlannerFrame" && document.hasFocus()) ||
          (adminPlanner() && parent.document.hasFocus())) {
        plannerFocusTransfer = true;
        return;
      }
    }
    pauseSession();
    if (adminPlanner() && !parent.document.hasFocus()) parent.dispatchEvent(new Event("blur"));
  });
  if (adminPlanner()) {
    // When focus returns directly to the planner the outer window may not
    // receive its own focus event. Never leave its privacy screen suspended.
    addEventListener("focus", event => {
      if (event.target === window && event.isTrusted && !document.hidden && parent.document.hasFocus() &&
          parent.document.documentElement.hasAttribute("data-sc-session-locked")) {
        parent.dispatchEvent(new Event("focus"));
      }
    });
  }
  addEventListener("focus", event => {
    if (event.target !== window) return;
    const transfer = plannerFocusTransfer && event.isTrusted && !sessionAway && !sessionLocked && !document.hidden;
    plannerFocusTransfer = false;
    if (!transfer) activateSession();
  });
  addEventListener("pageshow", event => { if (event.persisted) checkVisibleSession(); });
  document.addEventListener("visibilitychange", checkVisibleSession);
  addEventListener("online", () => {
    if (quietResume && sessionIdentity && !sessionInvalid && !logoutIntent()) {
      if (document.hidden || !document.hasFocus()) { pauseSession(); return; }
      if (!sessionLocked) {
        // A reply requested before connectivity returned cannot verify the current cookie.
        sessionGeneration++;
        ensureSession({ force: true });
        return;
      }
    }
    resumeSession();
  });
  addEventListener("storage", event => { if (event.key === SESSION_EVENT || event.key === LOGOUT_KEY) resumeSession(); });

  // Retry-After is either a number of seconds or an HTTP date. Prefer the server's Date
  // header for absolute deadlines, including on a device whose clock hasn't been corrected yet.
  function retryAfterMs(response, fallbackMs = 0) {
    const value = response.headers.get("Retry-After")?.trim() || "";
    if (/^\d+$/.test(value)) {
      const ms = Number(value) * 1000;
      return Number.isFinite(ms) ? ms : fallbackMs;
    }
    if (!/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(value)) return fallbackMs;
    const until = Date.parse(value);
    if (!Number.isFinite(until)) return fallbackMs;
    const sent = Date.parse(response.headers.get("Date"));
    return Math.max(0, until - (Number.isFinite(sent) ? sent : Date.now()));
  }

  /* ---------- several devices at once ---------- */

  // Every `ms` while the page is in view, asks GET /api/changes whether something changed elsewhere (keyOf picks
  // the counters this page cares about) and, once it may (canRedraw: nothing open or half typed), calls redraw.
  // now: also check straight away.
  /* Live updates (GET /api/live, src/live.ts): one WebSocket per page that the server uses to say the moment
   * anything changes, with the change counters ({docs, rota, accounts}, as GET /api/changes). While it's open, pages
   * stop asking every few seconds and only check now and then; when it drops (no signal, the phone locked, a
   * deploy), they ask as before until it's back. Listeners get the counters, or {open: true|false}. */
  const liveFns = new Set();
  const keepLive = () => {};
  let ws = null, wsOpen = false, retries = 0, retryT = null, lastPong = 0, heartbeat = null;
  let changesRequest = null, changesController = null, changesRetryAt = 0;
  // The diary and every revision watcher in this tab share the request, including the body
  // read and any server cooldown. null means the server asked us to wait.
  async function readChanges(signal) {
    if (sessionInvalid || signal?.aborted || performance.now() < changesRetryAt) return null;
    if (changesController?.signal.aborted) {
      await changesRequest.catch(() => {});
      return readChanges(signal);
    }
    if (!changesRequest) {
      const controller = new AbortController();
      changesController = controller;
      const timeout = setTimeout(() => controller.abort(), 15000);
      changesRequest = (async () => {
        if (sessionIdentity && !(await ensureSession())) throw sessionError();
        if (controller.signal.aborted) return null;
        const response = await fetch("/api/changes", { signal: controller.signal, headers: sessionHeaders(), cache: "no-store" });
        if (response.status === 429 || response.status === 503) {
          changesRetryAt = performance.now() + retryAfterMs(response, 5000);
          await response.body?.cancel();
          return null;
        }
        if (response.status === 401 && sessionIdentity) invalidateSession(true);
        if (response.status === 409 && sessionIdentity && (await response.json().catch(() => null))?.code === "session_changed") invalidateSession();
        if (!response.ok) throw new Error("Couldn't check for updates.");
        return response.json();
      })().finally(() => {
        clearTimeout(timeout);
        changesController = null;
        changesRequest = null;
      });
    }
    return changesRequest;
  }
  const tell = (m) => { for (const f of liveFns) try { f(m); } catch (e) { console.error(e); } };
  function reconnectLive() {
    if (sessionInvalid || document.hidden || !liveFns.size) return;
    // Stagger a room of devices reconnecting after a network failure or a Worker restart.
    const ceiling = Math.min(30000, 1000 * 2 ** retries++);
    retryT = setTimeout(liveConnect, ceiling * (0.5 + Math.random() / 2));
  }
  function liveConnect() {
    if (!liveFns.size || sessionInvalid || ws || document.hidden || !("WebSocket" in window)) return;
    clearTimeout(retryT);
    const workspace = /^\/rota(?:\/|$)/.test(location.pathname) ? "?workspace=rota" : "";
    try { ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/api/live" + workspace); } catch (e) { ws = null; reconnectLive(); return; }
    const me = ws;
    me.onopen = () => { if (ws !== me) return; wsOpen = true; lastPong = performance.now(); tell({ open: true }); };
    me.onmessage = (e) => {
      if (ws !== me) return;
      if (e.data === "pong") { retries = 0; lastPong = performance.now(); return; }
      let c = null;
      try { c = JSON.parse(e.data); } catch (_) {}
      if (c && typeof c.docs === "number") tell(c);
    };
    me.onclose = () => {
      if (ws !== me) return;
      const was = wsOpen;
      ws = null; wsOpen = false;
      if (was) tell({ open: false });
      reconnectLive();
    };
    me.onerror = () => {};
  }
  // A keep-alive every 25 s (answered by the server without waking it); no answer for a while means the line is dead.
  function pingLive() {
    if (!ws || !wsOpen) return;
    if (performance.now() - lastPong > 70000) { ws.close(); return; }
    try { ws.send("ping"); } catch (e) {}
  }
  function stopLive() {
    clearTimeout(retryT); clearInterval(heartbeat);
    heartbeat = null; retries = 0; wsOpen = false;
    const socket = ws;
    ws = null;
    socket?.close();
    changesController?.abort();
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) liveConnect(); });
  addEventListener("online", () => { retries = 0; liveConnect(); });
  // An open socket can prevent a browser from storing the page in its back/forward cache.
  // Retain only the local subscriptions and have the reconnect perform the usual catch-up.
  addEventListener("pagehide", stopLive);
  addEventListener("pageshow", event => {
    if (!event.persisted || !liveFns.size || sessionInvalid) return;
    if (!heartbeat) heartbeat = setInterval(pingLive, 25000);
    liveConnect();
  });
  addEventListener("sc:session-invalid", () => { liveFns.clear(); stopLive(); });
  /** Listens for live changes; returns whether the line is open right now. */
  function live(fn) {
    const listener = fn || (!liveFns.size ? keepLive : null);
    if (listener) liveFns.add(listener);
    if (!heartbeat) heartbeat = setInterval(pingLive, 25000);
    liveConnect();
    return { open: () => wsOpen, dispose() {
      if (liveFns.delete(listener) && !liveFns.size) stopLive();
    } };
  }

  // While the live line is open, checks only this often anyway (in case a message was missed).
  const LIVE_CHECK_MS = 60000;
  function watchChanges(ms, keyOf, canRedraw, redraw, now, { redrawInitially = false } = {}) {
    const lifetime = new AbortController();
    let known = null, pending = false, last = -Infinity, checking = false, pushed = null;
    let redrawTimer = null, drawing = false;
    // Keep one outstanding redraw and the latest notification. A burst of updates must not
    // repeatedly tear down a render. Recheck editor/permission state at the point of use.
    const scheduleRedraw = () => {
      if (!pending || drawing || redrawTimer !== null || document.hidden || lifetime.signal.aborted) return;
      redrawTimer = setTimeout(async () => {
        redrawTimer = null;
        if (lifetime.signal.aborted || document.hidden || sessionLocked || !canRedraw()) return;
        pending = false; drawing = true;
        try { await redraw(known); }
        catch (error) { console.error(error); }
        finally { drawing = false; scheduleRedraw(); }
      }, 50 + Math.random() * 100);
    };
    const seen = (c, changed = false) => {
      const key = keyOf(c);
      if (known === null ? redrawInitially || changed : key !== known) pending = true;
      known = key;
      scheduleRedraw();
    };
    const check = async () => {
      if (document.hidden || checking || lifetime.signal.aborted) return;
      checking = true;
      const before = pushed;
      try {
        const c = await readChanges(lifetime.signal);
        last = c ? performance.now() : -Infinity;
        // A delayed HTTP response mustn't roll back a newer WebSocket revision.
        if (c && !document.hidden && !lifetime.signal.aborted &&
            (pushed === before || (c.docs >= pushed.docs && c.accounts >= pushed.accounts && c.rota >= pushed.rota))) seen(c);
      } catch { last = -Infinity; }
      finally { checking = false; }
    };
    const line = live((m) => {
      if (m.open === true) check(); // anything missed while it was down
      else if (typeof m.docs === "number" && !document.hidden) { pushed = m; seen(m, true); }
    });
    const timer = setInterval(() => {
      scheduleRedraw();
      if (!line.open() || performance.now() - last >= LIVE_CHECK_MS) check();
    }, ms);
    document.addEventListener("focusout", scheduleRedraw, { signal: lifetime.signal });
    document.addEventListener("close", scheduleRedraw, { capture: true, signal: lifetime.signal });
    document.addEventListener("visibilitychange", check, { signal: lifetime.signal });
    function dispose() { lifetime.abort(); clearTimeout(redrawTimer); clearInterval(timer); line.dispose(); }
    addEventListener("sc:session-invalid", dispose, { signal: lifetime.signal });
    if (now) check();
    return dispose;
  }

  window.SC = Object.freeze({
    $, el, kids, svgi, initials, makeToast, tabTimings, pageTimer: () => timer("page"),
    dOf, isoOf, addDays, dow, monday, londonToday, londonNow, apiBody,
    goSignIn, signOut, switchStaffAccount, recheckOnPageshow, bindSession, startSession, loadingView, skeleton, reveal, ensureSession, sessionHeaders, notifyAuthChange, readChanges, watchChanges, live, clockOffset,
  });
})();
