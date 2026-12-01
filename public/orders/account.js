// The initials and the full name open the same account menu on the staff Orders workspace.
(() => {
  "use strict";
  const { el, svgi } = SC;
  const toast = SC.makeToast();
  const icons = {
    people: '<circle cx="9" cy="8" r="3"/><path d="M2 20v-2a7 7 0 0 1 14 0v2m0-15a3 3 0 0 1 0 6m2 3a6 6 0 0 1 4 6"/>',
    key: '<circle cx="8" cy="16" r="4"/><path d="m11 13 9-9m-3 3 3 3"/>',
    admin: '<path d="m12 3 8 3v6c0 5-5 8-8 10-3-2-8-5-8-10V6z"/><path d="m9 12 2 2 4-4"/>',
    out: '<path d="M14 3h6v18h-6m-4-4-5-5 5-5m-5 5h11"/>'
  };
  const roles = { staff: "Staff", manager: "Manager", admin: "Admin" };
  let panel, anchor;
  const locked = () => document.documentElement.matches("[data-sc-session-locked], [data-orders-locked]");

  let active;

  function clearIdentity() {
    const previous = active;
    active = null;
    previous?.picker?.close();
    previous?.request?.abort();
    if (previous?.pinOpen) PinPad.close();
  }

  function begin(trigger, me) {
    clearIdentity();
    if (locked() || !me?.user?.id) return;
    trigger.focus({ preventScroll: true });
    active = { me };
    return active;
  }

  async function verified(action) {
    if (action !== active || locked() || !await SC.ensureSession({ force: true })) return false;
    const headers = SC.sessionHeaders();
    return action === active && !locked() && headers["x-expected-user-id"] === action.me.user.id &&
      headers["x-expected-user-role"] === action.me.user.role;
  }

  function switchPerson(trigger, me) {
    if (!me?.quickSwitch) return;
    const action = begin(trigger, me);
    if (!action) return;
    const list = el("div", { class: "staff-account-people-list" });
    const picker = el("dialog", { class: "staff-account-people", "aria-labelledby": "staffSwitchTitle" },
      el("header", {}, el("h2", { id: "staffSwitchTitle" }, "Switch person"),
        el("button", { type: "button", autofocus: true, onclick: () => picker.close() }, "Close")),
      list, el("p", { class: "staff-account-people-note" }, "Not listed? ",
        el("button", { type: "button", onclick: () => { clearIdentity(); SC.signOut(); } }, "Sign in with your password")));
    action.picker = picker;
    picker.addEventListener("close", () => {
      action.request?.abort();
      picker.remove();
      if (active === action && !action.pinOpen) active = null;
    });
    function choose(person) {
      if (active !== action || locked()) return;
      picker.close();
      if (person.id === me.user.id) return;
      action.pinOpen = true;
      PinPad.open({ title: "Hi " + person.name.split(/\s+/)[0], sub: "Enter your quick PIN", onPin: async (pin, signal) => {
        if (!await verified(action) || signal.aborted) return "Reopen the account menu to continue.";
        await SC.switchStaffAccount(person.id, pin, signal);
      } });
    }
    async function load() {
      list.setAttribute("aria-busy", "true");
      list.replaceChildren(el("p", { role: "status" }, "Loading people…"));
      const controller = new AbortController();
      action.request = controller;
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        if (!await verified(action) || !picker.open) return;
        const response = await fetch("/api/auth/people", { cache: "no-store", signal: controller.signal, headers: SC.sessionHeaders() });
        if (!response.ok) throw new Error();
        const { people } = await response.json();
        if (!Array.isArray(people)) throw new Error();
        if (active !== action || !picker.open || locked()) return;
        list.replaceChildren(...people.map(person => el("button", { type: "button", onclick: () => choose(person) },
          el("span", {}, person.name), person.id === me.user.id ? el("small", {}, "Signed in now") : null)));
        if (!people.length) list.append(el("p", { role: "status" }, "No one has a quick PIN yet."));
      } catch {
        if (active === action && picker.open && !locked()) list.replaceChildren(
          el("p", { role: "status" }, "Couldn’t load people."),
          el("button", { type: "button", onclick: load }, "Try again"));
      } finally {
        clearTimeout(timeout);
        list.removeAttribute("aria-busy");
      }
    }
    document.body.append(picker);
    picker.showModal();
    load();
  }

  function setPin(trigger, me, onSaved) {
    if (!["staff", "manager"].includes(me?.user?.role)) return;
    const action = begin(trigger, me);
    if (!action) return;
    action.pinOpen = true;
    PinPad.open({ title: "Choose a quick PIN", sub: "4 digits, to switch to yourself on shared devices", onPin: first => {
      if (active !== action || locked()) return;
      PinPad.open({ title: "Enter it again", sub: "To check it", onPin: async (again, signal) => {
        if (again !== first) return "Those didn’t match. Enter the first PIN again.";
        if (!await verified(action) || signal.aborted) return "Reopen the account menu to continue.";
        const response = await fetch("/api/auth/pin", {
          method: "POST", headers: { ...SC.sessionHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify({ pin: again }), signal,
        });
        if (!response.ok) {
          const result = await response.json().catch(() => ({}));
          return result.message || "Couldn’t save the PIN. Try again.";
        }
        if (active === action && !signal.aborted && !locked()) {
          me.user.quickPin = true;
          onSaved?.();
        }
      } });
    } });
  }

  function close() {
    anchor?.setAttribute("aria-expanded", "false");
    anchor?.removeAttribute("aria-controls");
    panel?.close();
    window.removeEventListener("resize", position);
    panel = anchor = null;
  }

  function position() {
    if (!panel || !anchor) return;
    if (!anchor.getClientRects().length) { close(); return; }
    const margin = 12, gap = 8;
    const bounds = anchor.getBoundingClientRect();
    const above = bounds.top - margin - gap;
    const below = document.documentElement.clientHeight - bounds.bottom - margin - gap;
    const up = below < panel.scrollHeight && above > below;
    panel.style.maxHeight = Math.max(44, up ? above : below) + "px";
    panel.style.left = Math.max(margin, Math.min(bounds.right - panel.offsetWidth, document.documentElement.clientWidth - panel.offsetWidth - margin)) + "px";
    panel.style.top = (up ? bounds.top - gap - panel.offsetHeight : bounds.bottom + gap) + "px";
  }

  function open(trigger, me) {
    if (locked() || trigger.disabled) return;
    close();
    trigger.focus({ preventScroll: true });
    anchor = trigger;
    const toSettings = (hash) => {
      const url = new URL("/signin", new URL(me.links?.diary || "/", location.href));
      url.searchParams.set("next", location.href);
      url.hash = hash;
      return url.href;
    };
    function item(label, icon, target) {
      const href = typeof target === "string" ? target : undefined;
      return el(href ? "a" : "button", {
        href, type: href ? null : "button", role: "menuitem", tabindex: "-1",
        class: icon === "out" ? "staff-account-signout" : null,
        onclick: event => {
          if (locked()) { event.preventDefault(); close(); return; }
          close();
          if (!href) target();
        }
      }, svgi(icons[icon]), label);
    }
    const { user } = me;
    const menu = el("div", {id: "staffAccountMenu", role: "menu", "aria-label": "Account"},
      el("header", { class: "staff-account-who" }, el("strong", { text: user.name }), el("span", { text: roles[user.role] || "" })),
      me.quickSwitch && item("Switch person", "people", () => switchPerson(trigger, me)),
      user.role !== "admin" && item(user.quickPin ? "Change quick PIN" : "Set a quick PIN", "key", () => setPin(trigger, me, () => toast("Quick PIN saved."))),
      item("Change password", "key", toSettings("change")),
      item("Passkeys", "key", toSettings("passkeys")),
      user.role === "admin" && item("Admin", "admin", me.links?.admin || "/admin"),
      item("Sign out", "out", () => SC.signOut()));
    panel = el("dialog", { class: "staff-account-popover", "aria-label": "Account" }, menu);
    // Remove after the browser finishes this key event so Tab can advance from the trigger.
    panel.addEventListener("close", event => event.currentTarget.remove(), { once: true });
    panel.addEventListener("cancel", event => { event.preventDefault(); close(); });
    panel.addEventListener("click", event => {
      if (event.target === panel) close();
    });
    panel.addEventListener("keydown", event => {
      const items = [...menu.querySelectorAll("[role=menuitem]")];
      const at = items.indexOf(document.activeElement);
      if (event.key === "Tab") { close(); return; }
      const next = { Home: 0, End: items.length - 1, ArrowUp: (at - 1 + items.length) % items.length, ArrowDown: (at + 1) % items.length }[event.key];
      if (next !== undefined) { event.preventDefault(); items[next].focus(); }
    });
    document.body.append(panel);
    panel.showModal();
    position();
    window.addEventListener("resize", position);
    trigger.setAttribute("aria-controls", "staffAccountMenu");
    trigger.setAttribute("aria-expanded", "true");
    menu.querySelector("[role=menuitem]").focus({ preventScroll: true });
  }

  function clear() {
    close();
    clearIdentity();
  }

  new MutationObserver(() => { if (locked()) clear(); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ["data-sc-session-locked"] });
  window.SCOrdersAccount = { open, clear };
})();
