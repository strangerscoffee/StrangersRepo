// Sign-in page: username + password, choosing a password after a temporary one, changing a password,
// first-admin setup and admin password recovery.
(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const FORMS = ["signin", "newpw", "change", "setup", "recover"];
  const LOGOUT_KEY = "sc.logout.pending", SESSION_EVENT = "sc.session.event";
  // Prefixed on the staging site only (public/shared/core.js does the same).
  const LOGOUT_COOKIE = (document.documentElement?.dataset?.cookiePrefix || "") + "sfbb_logout_pending";
  let cookieDomain = "", finishingLogout = null, managingPasskeys = false;
  let pending = null; // Temporary credentials for the first-password form.
  const passkeys = window.SCStaffPasskeys;
  const passkeyButton = $("#passkeySignIn");
  const passkeysPage = location.hash === "#passkeys";
  function showPasskeySignIn(available) {
    passkeyButton.hidden = $("#passkeySignInHint").hidden = !available || !passkeys?.supported("get");
  }
  async function authRequest(url, init = {}) {
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 10000);
    try { const response = await fetch(url, { ...init, signal: controller.signal }); await response.clone().arrayBuffer(); return response; }
    finally { clearTimeout(timeout); }
  }
  function pendingLogout() {
    const match = document.cookie.match(new RegExp("(?:^|;\\s*)" + LOGOUT_COOKIE + "=([^;]*)"));
    if (match) { try { return decodeURIComponent(match[1]) || "1"; } catch (_) { return "1"; } }
    try { return localStorage.getItem(LOGOUT_KEY) || ""; } catch (_) { return ""; }
  }
  function rememberDomain(domain) {
    if (typeof domain === "string" && (!domain || location.hostname === domain || location.hostname.endsWith("." + domain))) cookieDomain = domain;
  }
  function notifySession() {
    try { localStorage.setItem(SESSION_EVENT, JSON.stringify({ nonce: Math.random().toString(36).slice(2), at: Date.now() })); } catch (_) {}
  }
  function clearPendingLogout() {
    try { localStorage.removeItem(LOGOUT_KEY); } catch (_) {}
    const cookie = LOGOUT_COOKIE + "=; Path=/; SameSite=Lax; Max-Age=0" + (location.protocol === "https:" ? "; Secure" : "");
    document.cookie = cookie;
    if (cookieDomain) document.cookie = cookie + "; Domain=" + cookieDomain;
    notifySession();
  }
  async function finishPendingLogout() {
    if (finishingLogout) return finishingLogout;
    const owner = pendingLogout();
    if (!owner) return true;
    show("signin"); $("#quick").hidden = true;
    document.querySelectorAll("button[type=submit]").forEach((button) => { button.disabled = true; });
    $("#err").textContent = "Finishing sign out. Reconnect to continue.";
    finishingLogout = (async () => {
      try {
        const me = await (await authRequest("/api/auth/me", { cache: "no-store" })).json(); rememberDomain(me.cookieDomain);
        const response = await authRequest("/api/auth/logout", { method: "POST", headers: owner !== "1" ? { "x-expected-user-id": owner } : {} });
        const changed = response.status === 409 && (await response.clone().json().catch(() => null))?.code === "session_changed";
        if (!response.ok && !changed) throw new Error();
        clearPendingLogout();
        document.querySelectorAll("button[type=submit]").forEach((button) => { button.disabled = false; });
        showPasskeySignIn(me.passkeysAvailable);
        show("signin"); $("#err").textContent = "Signed out. Sign in to continue."; quickSignIn();
        return true;
      } catch (_) { $("#err").textContent = "Sign out hasn't finished. Reconnect, then reload. The previous account won't resume here."; return false; }
      finally { finishingLogout = null; }
    })();
    return finishingLogout;
  }

  // Only paths on this site, or https links to its own subdomains (the rota sends people here to sign in and
  // back again), so the next= link can't send people anywhere else.
  const next = (() => {
    // Resolve it the way the browser will (it reads "\" as "/" and drops tabs and newlines), then check where
    // it actually lands.
    const n = new URLSearchParams(location.search).get("next") || "/";
    try {
      const u = new URL(n, location.origin);
      if (u.username || u.password) return "/";
      if (u.origin === location.origin) return u.href;
      if (u.protocol === "https:" && u.hostname.endsWith("." + location.hostname)) return u.href;
    } catch (e) {}
    return "/";
  })();
  const signedIn = () => {
    if (passkeysPage) location.reload();
    else location.replace(next);
  };

  function showPassword(button, visible) {
    const input = document.getElementById(button.getAttribute("aria-controls"));
    input.type = visible ? "text" : "password";
    button.textContent = visible ? "Hide" : "Show";
    button.setAttribute("aria-pressed", String(visible));
    return input;
  }

  // Keep validation beside the field, including when the keyboard reduces the visible form.
  const fieldMessage = document.createElement("p");
  fieldMessage.id = "signin-field-error";
  fieldMessage.className = "field-error";
  fieldMessage.setAttribute("role", "alert");

  let matchSource = null;
  function clearFieldError() {
    matchSource = null;
    const input = fieldMessage.closest(".field")?.querySelector("input");
    if (!input) return;
    input.removeAttribute("aria-invalid");
    const hints = input.getAttribute("aria-describedby").split(" ").filter(id => id !== fieldMessage.id);
    if (hints.length) input.setAttribute("aria-describedby", hints.join(" "));
    else input.removeAttribute("aria-describedby");
    fieldMessage.remove();
  }

  function fieldError(selector, message, compareWith = null) {
    const input = $(selector);
    matchSource = compareWith;
    input.closest(".field").append(fieldMessage);
    fieldMessage.textContent = message;
    input.setAttribute("aria-invalid", "true");
    input.setAttribute("aria-describedby", [input.getAttribute("aria-describedby"), fieldMessage.id].filter(Boolean).join(" "));
    input.focus();
  }

  document.addEventListener("input", event => {
    const field = fieldMessage.parentElement;
    if (!field) return;
    const passwordsNowMatch = event.target === matchSource && matchSource.value === field.querySelector("input").value;
    if (field.contains(event.target) || passwordsNowMatch) clearFieldError();
  });

  function show(id, focus) {
    clearFieldError();
    $("#signinLoading").hidden = true;
    $("#passkeys").hidden = true;
    const previous = $("form:not([hidden])");
    if (previous && previous.id !== id) {
      previous.querySelectorAll(".pw .show").forEach((button) => showPassword(button, false));
      previous.querySelectorAll("input[type=password]").forEach((input) => { input.value = ""; });
      if (previous.id === "newpw") {
        pending = null;
        previous.elements.username.value = "";
        $("#newpwTitle").textContent = "Choose your password";
      }
    }
    for (const f of FORMS) $("#" + f).hidden = f !== id;
    if ($("#quick").dataset.ready) $("#quick").hidden = id !== "signin"; // quick sign-in sits above the sign-in form only
    document.querySelectorAll(".err").forEach((e) => { e.textContent = ""; });
    const el = focus ? $(focus) : $(`#${id} input:not([hidden])`);
    if (el) el.focus();
  }

  async function post(url, body, signal) {
    if (pendingLogout() && !(await finishPendingLogout())) throw new Error("Finish signing out before signing in.");
    let res;
    try {
      res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
    } catch (e) {
      throw new Error("Couldn't reach the site. Check your connection.");
    }
    const data = await res.json().catch(() => ({}));
    if (signal?.aborted) throw new Error("Couldn't finish checking the PIN.");
    if (!res.ok) throw new Error(data.message || "Something went wrong. Try again.");
    if (data.user && (!window.SC || url === "/api/auth/passkeys/login/verify")) notifySession();
    return data;
  }

  async function postCredentials(form, url, body) {
    const fields = form.querySelectorAll("input:read-write:not([hidden])");
    fields.forEach(field => { field.readOnly = true; });
    try { return await post(url, body); }
    finally { fields.forEach(field => { field.readOnly = false; }); }
  }

  // Keep sign-in methods exclusive while an authenticator prompt or auth request is in progress.
  function onSubmit(id, fn, trigger) {
    const form = $("#" + id);
    (trigger || form).addEventListener(trigger ? "click" : "submit", async (e) => {
      e.preventDefault();
      const err = $(`#${id} .err`), btn = trigger || $(`#${id} button[type=submit]`);
      if (btn.disabled || pendingLogout() || form.getAttribute("aria-busy") === "true") return;
      clearFieldError();
      const label = btn.textContent;
      err.textContent = "";
      btn.textContent = "Please wait…";
      form.setAttribute("aria-busy", "true");
      const controls = [...form.querySelectorAll("[data-go], button[type=submit], #passkeySignIn")]
        .filter(button => trigger || button !== btn);
      // Keep the submit button in the tab order during a password request. The busy guard blocks repeat submissions.
      if (!trigger) btn.setAttribute("aria-disabled", "true");
      controls.forEach((button) => { button.disabled = true; });
      if (id === "signin") $("#quick").inert = true;
      try { await fn(form); } catch (x) { err.textContent = x.message; }
      finally {
        form.removeAttribute("aria-busy");
        btn.textContent = label;
        if (!trigger) {
          btn.removeAttribute("aria-disabled");
          btn.disabled = !!pendingLogout();
        }
        controls.forEach((button) => { button.disabled = !!pendingLogout(); });
        if (id === "signin") $("#quick").inert = false;
        if (trigger && document.activeElement === document.body) btn.focus();
      }
    });
  }

  const val = (s) => $(s).value;
  const user = (s) => $(s).value.trim().toLowerCase();
  function validNewPassword(first, confirmation) {
    if (val(first).length < 8) fieldError(first, "Passwords need at least 8 characters.");
    else if (val(first) !== val(confirmation)) fieldError(confirmation, "The two passwords don't match.", $(first));
    else return true;
    return false;
  }

  document.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => {
    if (b.form.getAttribute("aria-busy") === "true") return;
    if (b.dataset.go === "change") $("#cuser").value = $("#username").value;
    if (b.dataset.go === "recover") $("#ruser").value = $("#username").value;
    show(b.dataset.go);
  }));

  document.querySelectorAll(".pw .show").forEach((b) => b.addEventListener("click", (event) => {
    const input = showPassword(b, b.getAttribute("aria-pressed") !== "true");
    if (event.detail) input.focus({ preventScroll: true });
  }));

  /* ---------- sign in ---------- */

  onSubmit("signin", async form => {
    const username = user("#username"), password = val("#password");
    if (!username) return fieldError("#username", "Enter your username.");
    if (!password) return fieldError("#password", "Enter your password.");
    try {
      const r = await postCredentials(form, "/api/auth/login", { username, password });
      if (r.mustChange) {
        pending = { username, password };
        $("#newpw input[name=username]").value = username;
        $("#newpwTitle").textContent = `Hi ${r.name}, choose your password`;
        show("newpw", "#np1");
        return;
      }
      signedIn();
    } catch (x) {
      const passwordField = $("#password");
      passwordField.value = "";
      const active = document.activeElement;
      if (active === document.body || active === form.querySelector("button[type=submit]")) passwordField.focus();
      throw x;
    }
  });

  onSubmit("signin", async () => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    addEventListener("pagehide", abort, { once: true });
    try {
      const { challengeId, options } = await post("/api/auth/passkeys/login/options", {});
      const credential = await passkeys.useCredential(options, "get", controller.signal);
      if (controller.signal.aborted) return;
      if (pendingLogout()) throw new Error("Finish signing out before signing in.");
      await post("/api/auth/passkeys/login/verify", { challengeId, credential });
      signedIn();
    } catch (error) {
      throw new Error(passkeys.message(error));
    } finally {
      removeEventListener("pagehide", abort);
    }
  }, passkeyButton);

  onSubmit("newpw", async form => {
    if (!validNewPassword("#np1", "#np2")) return;
    await postCredentials(form, "/api/auth/change", { ...pending, newPassword: val("#np1") });
    signedIn();
  });

  /* ---------- change password ---------- */

  onSubmit("change", async form => {
    const username = user("#cuser"), password = val("#ccur");
    if (!username) return fieldError("#cuser", "Enter your username.");
    if (!password) return fieldError("#ccur", "Enter your current password.");
    if (!validNewPassword("#cnew", "#cnew2")) return;
    await postCredentials(form, "/api/auth/change", { username, password, newPassword: val("#cnew") });
    signedIn();
  });

  /* ---------- first admin ---------- */

  // Suggest a username from the name until the person types their own.
  let userEdited = false;
  $("#suser").addEventListener("input", () => { userEdited = true; });
  $("#sname").addEventListener("input", () => {
    if (!userEdited) $("#suser").value = $("#sname").value.toLowerCase().normalize("NFKD").replace(/[^a-z0-9 .-]/g, "").trim().replace(/\s+/g, ".").slice(0, 32);
  });

  onSubmit("setup", async form => {
    const name = val("#sname").trim(), username = user("#suser"), code = $("#scode")?.value.trim(); // staging asks for none
    if (!name) return fieldError("#sname", "Enter your name.");
    if (!username) return fieldError("#suser", "Choose a username.");
    if (!validNewPassword("#spw", "#spw2")) return;
    if (code === "") return fieldError("#scode", "Enter the setup code.");
    await postCredentials(form, "/api/auth/setup", { name, username, password: val("#spw"), code });
    location.replace("/admin");
  });

  /* ---------- admin password recovery ---------- */

  onSubmit("recover", async form => {
    const username = user("#ruser"), code = val("#rcode").trim();
    if (!username) return fieldError("#ruser", "Enter the admin username.");
    if (!validNewPassword("#rpw", "#rpw2")) return;
    if (!code) return fieldError("#rcode", `Enter the ${$("label[for=rcode]").textContent.toLowerCase()}.`);
    await postCredentials(form, "/api/auth/recover", { username, password: val("#rpw"), code });
    location.replace("/admin");
  });

  /* ---------- quick sign-in ---------- */

  // Lists people with a quick PIN, on a device someone has signed in on with a password (the server
  // returns nobody anywhere else). Tapping a name asks for their PIN (pinpad.js).
  async function quickSignIn() {
    let people = [];
    try { people = (await (await fetch("/api/auth/people")).json()).people || []; } catch (e) { return; }
    if (!people.length) return;
    const initials = (n) => n.split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
    const box = $("#quickPeople");
    box.replaceChildren(...people.map((p) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "person";
      const av = document.createElement("span"); av.className = "av"; av.textContent = initials(p.name);
      const nm = document.createElement("span"); nm.textContent = p.name;
      b.append(av, nm);
      b.addEventListener("click", () => PinPad.open({
        title: `Hi ${p.name.split(" ")[0]}`, sub: "Enter your quick PIN",
        onPin: async (pin, signal) => {
          try { await post("/api/auth/switch", { id: p.id, pin }, signal); } catch (e) { return e.message; }
          if (signal.aborted) return "Couldn't finish checking the PIN.";
          signedIn();
          return null;
        },
      }));
      return b;
    }));
    $("#quick").dataset.ready = "1";
    $("#quick").hidden = $("#signin").hidden;
  }

  /* ---------- start ---------- */

  const hadPendingLogout = !!pendingLogout();
  if (hadPendingLogout) finishPendingLogout();
  else authRequest("/api/auth/me").then((r) => r.json()).then((me) => {
    const { user, setupNeeded } = me;
    rememberDomain(me.cookieDomain);
    if (pendingLogout()) { finishPendingLogout(); return; }
    if (user && location.hash === "#change") { show("change"); return; } // from the diary's account menu
    if (user && passkeysPage && passkeys && window.SC) {
      managingPasskeys = true;
      $("#signinLoading").hidden = true;
      return passkeys.setup(me, next, pendingLogout);
    }
    if (user) { location.replace(next); return; }
    show(setupNeeded ? "setup" : "signin");
    showPasskeySignIn(me.passkeysAvailable);
    if (!setupNeeded) quickSignIn();
  }).catch(() => {
    show("signin");
    $("#err").textContent = "Couldn't reach the site. Check your connection and reload.";
  });
  addEventListener("online", () => { if (!managingPasskeys && pendingLogout()) finishPendingLogout(); });
  addEventListener("focus", () => { if (!managingPasskeys && pendingLogout()) finishPendingLogout(); });
  addEventListener("storage", (event) => {
    if (!managingPasskeys && event.key === LOGOUT_KEY && pendingLogout()) finishPendingLogout();
  });
})();
