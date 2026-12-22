// The moving parts every Strangers site shares, and the small helpers that go with them. Looks: /shared/parts.css.
//
// A classic script that loads after /shared/core.js and defines window.SCParts and four elements:
//   <sc-stepper>  a number changed with − and + or typed      <sc-tabs>  a row of tabs and their panels
//   <sc-menu>     a button and its list of choices            <sc-sheet> a window over the page, round a <dialog>
// They work the same from raw HTML, SC.el() or a template, and keep every listener on themselves (anything on the page
// itself lasts only while a menu is open), so a page can redraw over them freely. Text always goes in as text.
(() => {
  "use strict";
  const { $, el, addDays, dOf, isoOf, londonToday, makeToast } = window.SC;

  /* ---------- safe HTML: every ${value} is escaped unless it's itself html`` ---------- */

  // The same key as Admin's html``, so either one's markup can be put inside the other's. Data from the server is
  // JSON, which can't hold a symbol, so nothing typed into a record can pass for markup.
  const HTML = Symbol.for("sc.html");
  const isHtml = value => typeof value === "object" && value !== null && HTML in value;
  const escape = value => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const nothing = value => value == null || value === false || value === true;
  const markup = value => nothing(value) ? "" : Array.isArray(value) ? value.map(markup).join("") : isHtml(value) ? value[HTML] : escape(value);
  const html = (strings, ...values) => ({ [HTML]: strings.reduce((all, string, i) => all + markup(values[i - 1]) + string) });
  /** Content as nodes: html``, an element, words, or a list of them. */
  function nodes(content) {
    if (nothing(content)) return [];
    if (Array.isArray(content)) return content.flatMap(nodes);
    if (content instanceof Node) return [content];
    if (!isHtml(content)) return [document.createTextNode(String(content))];
    const template = document.createElement("template");
    template.innerHTML = content[HTML];
    return [...template.content.childNodes];
  }
  /** Shows content in an element, in place of what was there. */
  const put = (element, content) => element.replaceChildren(...nodes(content));

  const dots = (...places) => places.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.6" fill="currentColor" stroke="none"/>`).join("");
  const DRAWINGS = {
    close: '<path d="M6 6l12 12M18 6 6 18"/>', minus: '<path d="M6 12h12"/>', plus: '<path d="M12 6v12M6 12h12"/>',
    tick: '<path d="m5 12.5 4.5 4.5L19 7.5"/>', next: '<path d="m9 6 6 6-6 6"/>', back: '<path d="m15 6-6 6 6 6"/>', down: '<path d="m6 9 6 6 6-6"/>',
    search: '<circle cx="11" cy="11" r="6"/><path d="m20 20-4.5-4.5"/>', more: dots([6, 12], [12, 12], [18, 12]),
    basket: '<path d="M4 5h2l2 10h9.5L20 8H7"/>' + dots([9.5, 19.5], [16.5, 19.5]), person: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c.9-3.8 3.8-6 7-6s6.1 2.2 7 6"/>',
    coffee: '<path d="M5 8h12v6a5 5 0 0 1-5 5h-2a5 5 0 0 1-5-5zM17 10h1.5a2.5 2.5 0 0 1 0 5H17M9 2.5v2.5M13 2.5v2.5"/>',
    orders: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6"/>', bin: '<path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/>',
  };
  /** One of the shared line drawings, for a template. */
  const icon = name => ({ [HTML]: `<svg class="sc-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${DRAWINGS[name]}</svg>` });

  /* ---------- money, days and times ---------- */

  const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
  /** Whole pence as pounds: 744 is £7.44. Anything else is refused, so a wrong sum never shows as money. */
  function money(pence) {
    if (!Number.isSafeInteger(pence)) throw new RangeError("Money has to be a whole number of pence.");
    return pounds.format((pence || 0) / 100); // A sum can come to minus zero, which would show as -£0.00.
  }

  const uk = options => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", ...options });
  const isoDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });
  const clock = uk({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const DAYS = { short: { day: "numeric", month: "short" }, usual: { weekday: "short", day: "numeric", month: "short" }, long: { weekday: "long", day: "numeric", month: "long", year: "numeric" } };
  const dayFormats = Object.fromEntries(Object.entries(DAYS).flatMap(([style, options]) => [[style, uk(options)], [style + "+", uk({ ...options, year: "numeric" })]]));
  const UNKNOWN = "Date unavailable";
  /** A day or a time as a Date, or undefined when it isn't one: nothing there, 0, or a day that doesn't exist. */
  function moment(at) {
    const isDay = typeof at === "string" && /^\d{4}-\d{2}-\d{2}$/.test(at);
    const date = isDay ? dOf(at) : new Date(at);
    return at && at !== true && Number.isFinite(date.getTime()) && (!isDay || isoOf(date) === at) ? date : undefined;
  }
  /** A day (YYYY-MM-DD) or a time as its UK day: "Thu 24 Dec", with the year when it isn't this one. style: short, usual or long. */
  function day(at, style = "usual") {
    const date = moment(at);
    if (!date) return UNKNOWN;
    const thisYear = isoDay.format(date).slice(0, 4) === londonToday().slice(0, 4);
    return dayFormats[style + (thisYear ? "" : "+")].format(date).replaceAll(",", "");
  }
  /** A time on the UK clock: "14:05". */
  function time(at) {
    const date = moment(at);
    return date ? clock.format(date) : UNKNOWN;
  }
  /** A time beside its day: "Today at 14:05", "Yesterday at 09:30", "Thu 24 Dec at 08:00". */
  function when(at) {
    if (!moment(at)) return UNKNOWN;
    const on = isoDay.format(new Date(at)), today = londonToday();
    const near = { [today]: "Today", [addDays(today, -1)]: "Yesterday", [addDays(today, 1)]: "Tomorrow" }[on];
    return `${near || day(at)} at ${time(at)}`;
  }

  /* ---------- shared by the elements ---------- */

  let made = 0;
  /** An id to point aria at. Ours are given afresh, so markup copied with one never ends up sharing it. */
  function nameFor(element) {
    if (!element.id || element.id.startsWith("sc-part-")) element.id = "sc-part-" + ++made;
    return element.id;
  }
  /** Runs once an element's children have been read, however early the script loaded. */
  function onceRead(element, run) {
    if (document.readyState !== "loading") run();
    else document.addEventListener("DOMContentLoaded", () => { if (element.isConnected) run(); }, { once: true });
  }
  const showing = element => !!element?.isConnected && element.getClientRects().length > 0;
  const focusedNow = () => {
    let at = document.activeElement;
    while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement;
    return at;
  };
  // Safari doesn't focus a button that's clicked, so remember it: a window gives the focus back to what opened it.
  let pressed;
  document.addEventListener("click", event => {
    const control = event.composedPath()[0]?.closest?.("button,a[href],summary,[tabindex]");
    if (control) pressed = new WeakRef(control);
  }, true);

  /* ---------- <sc-stepper value="6" name="bags" label="Bags of Rocko Mountain" zero="Left out"> ----------
   * min (0) and max (999) can be set too. Reading or setting .value gives a number. It sends the usual input and change
   * events, and its box is an ordinary field, so a form reads it by name and can be reset. */

  class Stepper extends HTMLElement {
    static observedAttributes = ["value", "min", "max", "name", "label", "zero", "disabled"];
    #input;
    #zero;
    #said;
    #start; // What a form's reset goes back to.
    #placed; // Ends its one listener outside itself, on its form.
    connectedCallback() {
      // Set as a plain property before the script arrived: put it through the setter.
      if (Object.hasOwn(this, "value")) { const value = this.value; delete this.value; this.value = value; }
      // Markup copied from a stepper already has its insides. They have no listeners, so they're made again.
      if (!this.#input || !this.contains(this.#input)) this.#build();
      this.#show();
      this.#placed = new AbortController();
      this.#input.form?.addEventListener("reset", event => { if (!event.defaultPrevented) { this.value = this.#start; this.#show(true); } }, { signal: this.#placed.signal });
    }
    disconnectedCallback() { this.#placed?.abort(); }
    attributeChangedCallback() { if (this.#input) this.#show(); }
    get #least() { return this.#number("min", 0); }
    get #most() { return this.#number("max", 999); }
    #number(attribute, usual) {
      const value = this.getAttribute(attribute);
      return /^\d+$/.test(value ?? "") ? Number(value) : usual;
    }
    #within(value) { return Math.min(this.#most, Math.max(this.#least, Math.round(value))); }
    get value() { return this.#within(this.#number("value", this.#least)); }
    set value(value) { this.setAttribute("value", this.#within(Number(value) || 0)); }

    #build() {
      const button = (words, drawing, by) => {
        const made = el("button", { type: "button", onclick: () => this.#move(by, true) });
        put(made, icon(drawing));
        made.dataset.words = words;
        return made;
      };
      this.#input = el("input", {
        type: "text", inputmode: "numeric", pattern: "[0-9]*", autocomplete: "off", enterkeyhint: "done", role: "spinbutton",
        oninput: () => this.#typed(), onchange: () => this.#show(true), onkeydown: event => this.#key(event),
      });
      // A first tap picks the whole number, ready to type over.
      let arrived = false;
      this.#input.addEventListener("focus", () => { arrived = true; });
      this.#input.addEventListener("click", () => { if (arrived) this.#input.select(); arrived = false; });
      this.#input.addEventListener("blur", () => { this.#show(true); });
      this.#start = this.value;
      this.#input.defaultValue = this.#start;
      this.#zero = el("span", { class: "sc-stepper-zero", "aria-hidden": "true" });
      this.#said = el("span", { class: "sc-said", role: "status" });
      this.replaceChildren(button("One fewer", "minus", -1), el("span", { class: "sc-stepper-box" }, this.#input, this.#zero, this.#said), button("One more", "plus", 1));
    }
    #typed() {
      const digits = this.#input.value.replace(/\D/g, "");
      if (digits !== this.#input.value) this.#input.value = digits;
      if (!digits) return; // Emptied on the way to another number. Leaving it empty keeps the last one.
      if (Number(digits) > this.#most) { this.#input.value = this.#most; this.#said.textContent = `${this.#most} is the most`; }
      this.value = Number(digits);
    }
    /** pressed: with a button, whose own name never changes, so the new number is said as well. */
    #move(by, pressed) {
      const before = this.value;
      this.value = before + by;
      if (this.value === before) return;
      this.#show(true);
      this.#said.textContent = pressed ? this.#input.getAttribute("aria-valuetext") || String(this.value) : "";
      for (const type of ["input", "change"]) this.#input.dispatchEvent(new Event(type, { bubbles: true }));
    }
    #key(event) {
      const by = { ArrowUp: 1, ArrowDown: -1, PageUp: 10, PageDown: -10 }[event.key];
      if (!by || event.altKey || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      this.#move(by);
    }
    /** settled: also tidy the words in the box, which are left alone while someone is typing. */
    #show(settled) {
      const { value } = this, input = this.#input, label = this.getAttribute("label"), zero = this.getAttribute("zero") || "";
      const off = this.hasAttribute("disabled");
      if (settled && input.value && Number(input.value) < this.#least) this.#said.textContent = `${value} is the least`;
      if (settled || focusedNow() !== input) input.value = value;
      input.name = this.getAttribute("name") || "";
      input.disabled = off;
      const leftOut = !value && zero;
      const facts = { "aria-label": label || "Quantity", "aria-valuenow": value, "aria-valuemin": this.#least, "aria-valuemax": this.#most, "aria-valuetext": leftOut ? zero : null };
      for (const [name, fact] of Object.entries(facts)) fact == null ? input.removeAttribute(name) : input.setAttribute(name, fact);
      this.#zero.textContent = zero;
      this.toggleAttribute("data-zero", !!leftOut);
      const [fewer, more] = [this.firstElementChild, this.lastElementChild];
      for (const [button, stopped] of [[fewer, value <= this.#least], [more, value >= this.#most]]) {
        button.setAttribute("aria-label", button.dataset.words + (label ? ": " + label : ""));
        button.disabled = off;
        // Not disabled at the end of the range: that would drop the focus of whoever just pressed it.
        button.setAttribute("aria-disabled", String(off || stopped));
      }
    }
  }

  /* ---------- <sc-tabs label="Order views"> ----------
   *   <div class="sc-tab-row"><button type="button">Orders</button>…</div><div class="sc-tab-panel">…</div>…
   * One panel for each button, in the same order. aria-selected="true" on a button starts there. Arrow keys move
   * between them. Sends "sc-tab" with detail.index when a person changes it. The buttons and panels can be redrawn by
   * themselves: the same place stays chosen unless the new markup says otherwise. */

  class Tabs extends HTMLElement {
    #index = 0;
    #watched; // The row being watched for tabs hidden past its end.
    #redrawn = new MutationObserver(() => this.#ready());
    #faded = () => this.#fade();
    #resized = new ResizeObserver(this.#faded);
    constructor() {
      super();
      this.addEventListener("click", event => {
        const tab = event.target.closest("button");
        if (this.#tabs.includes(tab)) this.#choose(tab, true);
      });
      this.addEventListener("keydown", event => {
        const tabs = this.#tabs, at = tabs.indexOf(event.target);
        if (at < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
        const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: -1 }[event.key];
        if (to === undefined) return;
        event.preventDefault();
        const tab = tabs.at(to % tabs.length);
        this.#choose(tab, true);
        tab.focus();
      });
    }
    connectedCallback() { onceRead(this, () => this.#ready()); }
    disconnectedCallback() { this.#redrawn.disconnect(); this.#resized.disconnect(); this.#watched = undefined; }
    /** Names and joins the buttons and panels that are there now. Runs again whenever they're redrawn. */
    #ready() {
      if (!this.isConnected) return;
      const row = this.#row, tabs = this.#tabs, panels = this.#panels;
      this.#redrawn.disconnect();
      this.#redrawn.observe(this, { childList: true });
      this.#resized.disconnect();
      this.#watched = row;
      if (!row) return;
      row.addEventListener("scroll", this.#faded, { passive: true });
      this.#redrawn.observe(row, { childList: true });
      for (const each of [row, ...tabs]) this.#resized.observe(each);
      row.setAttribute("role", "tablist");
      if (this.hasAttribute("label")) row.setAttribute("aria-label", this.getAttribute("label"));
      tabs.forEach((tab, i) => {
        tab.setAttribute("role", "tab");
        if (!panels[i]) return;
        panels[i].setAttribute("role", "tabpanel");
        panels[i].tabIndex = 0;
        panels[i].setAttribute("aria-labelledby", nameFor(tab));
        tab.setAttribute("aria-controls", nameFor(panels[i]));
      });
      if (tabs.length) this.#choose(tabs.find(tab => tab.getAttribute("aria-selected") === "true") || tabs[this.#index] || tabs[0]);
      this.#fade();
    }
    /** Says at which end there are more tabs, for the stylesheet to fade. */
    #fade() {
      const row = this.#watched;
      if (!row) return;
      const before = row.scrollLeft > 4, after = row.scrollLeft + row.clientWidth < row.scrollWidth - 4;
      if (before || after) row.dataset.more = before && after ? "both" : before ? "before" : "after";
      else delete row.dataset.more;
    }
    get #row() { return this.querySelector(":scope > .sc-tab-row"); }
    get #tabs() { return [...this.#row?.querySelectorAll("button") || []]; }
    get #panels() { return [...this.children].filter(child => child.matches(".sc-tab-panel")); }
    /** The chosen tab's place, from 0. */
    get index() { return this.#tabs.findIndex(tab => tab.getAttribute("aria-selected") === "true"); }
    set index(index) { const tab = this.#tabs[index]; if (tab) this.#choose(tab); }
    #choose(chosen, byPerson) {
      const before = this.index, panels = this.#panels;
      this.#tabs.forEach((tab, i) => {
        tab.setAttribute("aria-selected", String(tab === chosen));
        tab.tabIndex = tab === chosen ? 0 : -1;
        if (panels[i]) panels[i].hidden = tab !== chosen;
      });
      this.#index = this.index;
      if (!byPerson || before === this.index) return;
      chosen.scrollIntoView({ block: "nearest", inline: "nearest" });
      this.dispatchEvent(new CustomEvent("sc-tab", { bubbles: true, detail: { index: this.index } }));
    }
  }

  /* ---------- <sc-menu> ----------
   *   <button class="sc-button">Actions</button><div class="sc-menu-list"><button>Print</button><a href>…</a><hr></div>
   * align="end" lines it up with the button's right edge. Choosing something closes the menu first, so whatever opens
   * next gives the focus back to the menu's button. */

  class Menu extends HTMLElement {
    #open; // Ends every listener this menu has on the page.
    #shown; // The list that's open, which a redraw may have taken away.
    #redrawn = new MutationObserver(() => {
      // Redrawn while open: what was showing has gone, so start again from the button.
      if (this.#open && (this.#list !== this.#shown || this.#button?.getAttribute("aria-expanded") !== "true")) this.close(focusedNow() === document.body);
      this.#ready();
    });
    #typedAt = 0;
    #typed = "";
    constructor() {
      super();
      this.addEventListener("click", event => {
        if (this.#button?.contains(event.target)) this.#open ? this.close() : this.open(event.detail ? null : "first");
        // Before the item's own click, so its listener finds the menu closed and the focus on the button.
        else if (this.#open && this.#items.some(item => item.contains(event.target))) this.close();
      }, true);
      this.addEventListener("keydown", event => this.#key(event));
    }
    connectedCallback() {
      onceRead(this, () => { this.#ready(); this.#redrawn.observe(this, { childList: true }); });
    }
    disconnectedCallback() { this.#redrawn.disconnect(); this.#shut(); }
    /** Names and joins the button and list that are there now. Runs again whenever they're redrawn. */
    #ready() {
      const button = this.#button, list = this.#list;
      if (!button || !list || this.#open) return;
      button.setAttribute("aria-haspopup", "menu");
      button.setAttribute("aria-expanded", "false");
      button.setAttribute("aria-controls", nameFor(list));
      list.setAttribute("role", "menu");
      list.setAttribute("aria-labelledby", nameFor(button));
      // The browser's own top layer keeps it above windows and out of anything that would cut it off.
      if (list.showPopover) list.popover = "manual";
      list.toggleAttribute("data-open", false);
      for (const line of list.querySelectorAll("hr")) line.setAttribute("role", "separator");
      for (const item of this.#items) { item.setAttribute("role", "menuitem"); item.tabIndex = -1; }
    }
    get #button() { return this.querySelector(":scope > button"); }
    get #list() { return this.querySelector(":scope > .sc-menu-list"); }
    get #items() { return [...this.#list?.querySelectorAll("button,a") || []]; }
    get #usable() { return this.#items.filter(item => !item.disabled && item.getAttribute("aria-disabled") !== "true" && showing(item)); }

    open(focus = "first") {
      const button = this.#button, list = this.#list;
      if (this.#open || !button || !list) return;
      this.#ready(); // The items may have been redrawn since.
      this.#shown = list;
      const { signal } = this.#open = new AbortController();
      button.setAttribute("aria-expanded", "true");
      list.toggleAttribute("data-open", true);
      list.showPopover?.();
      this.#place();
      document.addEventListener("pointerdown", event => { if (!event.composedPath().includes(this)) this.close(false); }, { capture: true, signal });
      addEventListener("resize", () => this.#place(), { signal });
      document.addEventListener("scroll", event => { if (!list.contains(event.target)) this.#place(); }, { capture: true, passive: true, signal });
      this.addEventListener("focusout", event => { if (event.relatedTarget && !this.contains(event.relatedTarget)) this.close(false); }, { signal });
      // Opened by a press, the focus is on the button, even in Safari: that's where Escape and the arrows are listened for.
      const items = this.#usable, to = focus ? items.at(focus === "last" ? -1 : 0) : undefined;
      (to || button).focus({ preventScroll: true });
    }
    close(giveFocusBack = true) {
      if (!this.#open) return;
      if (giveFocusBack) this.#button?.focus({ preventScroll: true });
      this.#shut();
    }
    #shut() {
      if (!this.#open) return;
      this.#open.abort();
      this.#open = undefined;
      const list = this.#shown;
      this.#shown = undefined;
      this.#button?.setAttribute("aria-expanded", "false");
      list?.toggleAttribute("data-open", false);
      if (list?.isConnected && list.popover) list.hidePopover();
    }
    /** Under the button, or above it when there's more room there, and always on the screen. */
    #place() {
      const list = this.#shown;
      if (!this.#button || !list?.isConnected || !list.popover) return; // Being redrawn, or an older browser: the stylesheet hangs it from the button.
      const edge = 8, gap = 6, at = this.#button.getBoundingClientRect();
      const { clientWidth, clientHeight } = document.documentElement;
      list.style.maxHeight = "";
      const { offsetWidth: width, scrollHeight } = list;
      const below = clientHeight - at.bottom - gap - edge, above = at.top - gap - edge;
      const up = scrollHeight > below && above > below;
      list.style.maxHeight = Math.max(96, up ? above : below) + "px";
      const left = this.getAttribute("align") === "end" ? at.right - width : at.left;
      list.style.left = Math.max(edge, Math.min(left, clientWidth - width - edge)) + "px";
      list.style.top = (up ? at.top - gap - list.offsetHeight : at.bottom + gap) + "px";
    }
    #key(event) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
      const { key } = event, onButton = this.#button?.contains(event.target);
      if (!this.#open) {
        if (!onButton || key !== "ArrowDown" && key !== "ArrowUp") return;
        event.preventDefault();
        this.open(key === "ArrowUp" ? "last" : "first");
        return;
      }
      if (key === "Escape") {
        // Only the menu: a window underneath stays open.
        event.preventDefault(); event.stopPropagation();
        this.close();
        return;
      }
      if (key === "Tab") { this.close(); return; }
      const items = this.#usable, at = items.indexOf(event.target);
      const to = { ArrowDown: at + 1, ArrowUp: at < 0 ? -1 : at - 1, Home: 0, End: -1 }[key];
      if (to !== undefined && items.length) {
        event.preventDefault();
        items.at(to % items.length).focus();
      } else if (key.length === 1 && key.trim()) {
        // Typing goes to the next choice that starts with those letters.
        const soon = event.timeStamp - this.#typedAt < 700;
        this.#typed = soon ? this.#typed + key.toLowerCase() : key.toLowerCase();
        this.#typedAt = event.timeStamp;
        const from = this.#typed.length > 1 ? at : at + 1;
        [...items.slice(Math.max(0, from)), ...items].find(item => item.textContent.trim().toLowerCase().startsWith(this.#typed))?.focus();
      }
    }
  }

  /* ---------- <sc-sheet><dialog><header class="sc-sheet-head"><h2>…</h2>…</header>…</dialog></sc-sheet> ----------
   * .open() shows it. A [data-close] button, Escape or a press outside closes it. With the ask attribute it first asks
   * about anything typed and not saved; call .saved() once it is. Sends "sc-close" with detail.answer: the data-close
   * value or what was given to close(). SCParts.sheet() makes one, shows it and takes it away again. */

  const openSheets = [];

  class Sheet extends HTMLElement {
    #opener;
    #answer;
    #start = "";
    #asking = false;
    #outside = false;
    #settle;
    #waiting; // Holds it back while the page is covered to check who's signed in.
    /** Settles with the answer when the window closes. */
    closed = Promise.resolve();
    constructor() {
      super();
      this.addEventListener("click", event => {
        const button = event.target.closest?.("[data-close]");
        if (button && this.#owns(button)) void this.leave(button.dataset.close || undefined);
        else if (event.target === this.dialog && this.#outside) void this.leave();
        this.#outside = false;
      });
      // Both ends of the press have to be outside, so selecting text and letting go over the edge closes nothing.
      this.addEventListener("pointerdown", event => {
        const box = this.dialog?.getBoundingClientRect();
        this.#outside = !!box && event.target === this.dialog &&
          (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom);
      });
      this.addEventListener("keydown", event => {
        if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || !this.dialog?.open || !this.#owns(event.target)) return;
        event.preventDefault();
        event.stopPropagation();
        void this.leave();
      });
      // A phone's back gesture. Neither of these events bubbles, so listen on the way down.
      this.addEventListener("cancel", event => { if (event.target === this.dialog) { event.preventDefault(); void this.leave(); } }, true);
      // The browser says so a moment later, by which time it may have been opened again.
      this.addEventListener("close", event => { if (event.target === this.dialog && !this.dialog.open) this.#finish(); }, true);
      // A form inside with method="dialog" closes it by itself, so ask first here too.
      this.addEventListener("submit", event => {
        const by = event.submitter, how = by?.getAttribute("formmethod") || event.target.getAttribute("method");
        if (event.defaultPrevented || how?.toLowerCase() !== "dialog" || !this.#owns(event.target)) return;
        event.preventDefault();
        if (!by?.hasAttribute("data-close")) void this.leave(by?.value || undefined);
      });
    }
    connectedCallback() {
      onceRead(this, () => {
        const heading = this.dialog?.querySelector("h2");
        this.dialog?.classList.add("sc-sheet");
        if (heading && !this.dialog.hasAttribute("aria-label")) this.dialog.setAttribute("aria-labelledby", nameFor(heading));
        // Moved to another part of the page while open: the browser no longer treats it as a window, so show it again.
        if (openSheets.includes(this) && this.dialog.open && !this.dialog.matches(":modal")) { this.dialog.removeAttribute("open"); this.#show(); }
      });
    }
    disconnectedCallback() {
      // Redrawn over while open: put the page back as if it had been closed.
      queueMicrotask(() => {
        if (!this.isConnected) this.close();
      });
    }
    #owns(node) { return node.closest?.("sc-sheet") === this; }
    get dialog() { return this.querySelector(":scope > dialog"); }

    open(opener) {
      const { dialog } = this;
      if (!dialog || dialog.open || this.#waiting) return this;
      this.#finish(); // Closed a moment ago by the browser, which hasn't said so yet.
      const focused = focusedNow();
      this.#opener = opener || (focused && focused !== document.body && !focused.closest("#sc-session-shield") ? focused : pressed?.deref());
      this.#answer = undefined;
      this.closed = new Promise(settle => { this.#settle = settle; });
      openSheets.push(this);
      this.saved();
      this.#show();
      return this;
    }
    #show() {
      const { dialog } = this, page = document.documentElement, covered = () => page.hasAttribute("data-sc-session-locked");
      this.#stopWaiting();
      if (covered()) {
        // The cover's Try again has to stay on top, or nobody could press it. Show this once it lifts.
        const { signal } = this.#waiting = new AbortController();
        const lifted = new MutationObserver(() => { if (!covered()) this.#show(); });
        lifted.observe(page, { attributes: true, attributeFilter: ["data-sc-session-locked"] });
        signal.addEventListener("abort", () => lifted.disconnect());
        addEventListener("sc:session-invalid", () => this.close(), { signal });
        return;
      }
      dialog.showModal();
      const first = dialog.querySelector("[autofocus]") || dialog.querySelector("h2");
      if (first?.matches("h2")) first.tabIndex = -1;
      first?.focus({ preventScroll: true });
    }
    #stopWaiting() { this.#waiting?.abort(); this.#waiting = undefined; }
    /** Closes it now, whatever has been typed. */
    close(answer) {
      if (!openSheets.includes(this)) return;
      this.#answer = answer;
      if (this.dialog?.open) this.dialog.close();
      this.#finish();
    }
    /** Closes it the way a person would: asking first about anything typed and not saved. */
    async leave(answer) {
      if (this.#asking) return false;
      if (this.hasAttribute("ask") && this.changed) {
        this.#asking = true;
        const sure = await confirm({
          title: this.getAttribute("ask") || "Leave without saving?", text: "What you’ve changed here hasn’t been saved.",
          yes: "Leave without saving", no: "Keep editing", danger: true, host: this.parentNode,
        });
        this.#asking = false;
        if (!sure || !openSheets.includes(this)) return false;
      }
      this.close(answer);
      return true;
    }
    /** Whether any field differs from when it opened or was last saved. */
    get changed() { return this.#fields() !== this.#start; }
    saved() { this.#start = this.#fields(); }
    #fields() {
      return JSON.stringify([...this.dialog?.querySelectorAll("input,select,textarea") || []].map(field =>
        /^(?:checkbox|radio)$/.test(field.type) ? field.checked : field.multiple && field.options ? [...field.selectedOptions].map(option => option.value) : field.value));
    }
    #finish() {
      const at = openSheets.indexOf(this);
      if (at < 0) return;
      openSheets.splice(at, 1);
      this.#stopWaiting();
      const toast = this.querySelector("#toast");
      if (toast) document.body.append(toast);
      // The page may have redrawn what opened it. Find the same thing again, or start from the page's main part.
      let back = this.#opener;
      if (!showing(back)) back = back?.id && document.getElementById(back.id);
      if (!showing(back) && !openSheets.length) back = document.querySelector("main[tabindex]");
      if (showing(back)) back.focus({ preventScroll: true });
      this.#opener = undefined;
      this.#settle?.(this.#answer);
      this.dispatchEvent(new CustomEvent("sc-close", { bubbles: true, detail: { answer: this.#answer } }));
    }
  }

  const define = (name, element) => { if (!customElements.get(name)) customElements.define(name, element); };
  define("sc-stepper", Stepper);
  define("sc-tabs", Tabs);
  define("sc-menu", Menu);
  define("sc-sheet", Sheet);

  /** Makes a window, shows it and returns it. title is words; body and foot are html``, elements or words. size: small,
   *  usual or wide. ask: true, or the question to put when there are unsaved changes. host: where on the page it goes. */
  function sheet({ title, body, foot, size = "usual", ask, role, opener, host = document.body }) {
    const sheet = el("sc-sheet", { ask: ask === true ? "" : ask || null });
    const close = el("button", { class: "sc-button", type: "button", "data-kind": "quiet", "data-shape": "icon", "data-close": "", "aria-label": "Close" });
    put(close, icon("close"));
    sheet.append(el("dialog", { class: "sc-sheet", "data-size": size, role },
      el("header", { class: "sc-sheet-head" }, el("h2", { class: "sc-title" }, title), role === "alertdialog" ? null : close),
      el("div", { class: "sc-sheet-body" }, nodes(body)), foot ? el("footer", { class: "sc-sheet-foot" }, nodes(foot)) : null));
    // A question is read out with what happens next, not only its title.
    if (role === "alertdialog" && body) sheet.dialog.setAttribute("aria-describedby", nameFor(sheet.querySelector(".sc-sheet-body")));
    host.append(sheet);
    sheet.open(opener);
    sheet.addEventListener("sc-close", async event => {
      if (event.target !== sheet) return;
      await Promise.allSettled(sheet.dialog.getAnimations().map(animation => animation.finished));
      if (!openSheets.includes(sheet)) sheet.remove(); // Unless it's been opened again.
    });
    return sheet;
  }

  /** Asks before something that can't be undone. Settles with true only when they say yes. */
  async function confirm({ title, text, yes = "Yes", no = "Cancel", danger = false, opener, host }) {
    const button = (words, answer, kind, first) => el("button", { class: "sc-button", type: "button", "data-kind": kind, "data-close": answer, autofocus: first }, words);
    const asked = sheet({
      title, size: "small", role: "alertdialog", opener, host, body: text && el("p", {}, text),
      foot: [button(no, "no", "quiet", danger), button(yes, "yes", danger ? "remove" : "main", !danger)],
    });
    return await asked.closed === "yes";
  }

  /* ---------- messages, busy buttons and field problems ---------- */

  const sayInToast = makeToast(), sayForLonger = makeToast(3200, 20000);
  /** Reads words out without showing them. The hidden box has to be there, empty, for a moment before screen readers
   *  notice what's put in it, so it stays: one for the page, and one for each window, which hides the page's. */
  function sayAloud(home, words) {
    let box = home.querySelector(":scope > .sc-said");
    if (!box) home.append(box = el("div", { class: "sc-said", role: "status" }));
    box.textContent = "";
    setTimeout(() => { box.textContent = words; }, 150);
  }
  /** How much of the screen's foot a bar takes up, so a message sits above it and never hides its button. */
  function barAtFoot(home) {
    const bars = home.querySelectorAll(home === document.body ? ".sc-bottom-bar,.sc-total-bar" : ".sc-sheet-foot");
    return Math.max(0, ...[...bars].filter(showing).map(bar => bar.getBoundingClientRect())
      .filter(at => at.top > innerHeight / 2 && at.top < innerHeight).map(at => innerHeight - at.top));
  }
  /** A short message at the bottom of the page. action: ["Undo", fn]. Uses the page's own #toast if it has one. */
  function toast(message, action) {
    let box = $("#toast");
    if (!box) box = el("div", { id: "toast", class: "sc-toast", hidden: true });
    if (!box.classList.contains("sc-toast")) { sayInToast(message, action); return; }
    // Inside the window on top, or nothing in it could be pressed.
    const home = openSheets.findLast(({ dialog }) => dialog?.open)?.dialog || document.body, from = focusedNow();
    if (box.parentNode !== home) home.append(box);
    if (box.showPopover) box.popover = "manual";
    box.style.setProperty("--sc-toast-lift", barAtFoot(home) + "px");
    const act = action && [action[0], () => {
      action[1]();
      // The button has gone, so go back to where the keyboard was.
      const back = [from, home.querySelector("h2[tabindex]"), document.querySelector("main[tabindex]")].find(showing), now = focusedNow();
      if (now === document.body || !showing(now)) back?.focus({ preventScroll: true });
    }];
    // Whoever uses the keyboard gets longer to reach the button.
    (act && from?.matches(":focus-visible") ? sayForLonger : sayInToast)(message, act);
    sayAloud(home, action ? `${message}. ${action[0]}` : message);
    if (!box.popover) return;
    if (box.matches(":popover-open")) box.hidePopover();
    // Shown from where the keyboard is, its button comes next when Tab is pressed.
    box.showPopover(from && from !== document.body && home.contains(from) ? { source: from } : undefined);
  }

  /** Shows a button working until the work (a promise, or a function that starts it) is done, and returns its result.
   *  Pressing it again meanwhile does nothing. */
  async function busy(button, work, words = "Saving…") {
    if (button.getAttribute("aria-busy") === "true") return undefined;
    const before = [...button.childNodes], { minWidth } = button.style;
    const ignore = event => { event.preventDefault(); event.stopImmediatePropagation(); };
    button.style.minWidth = button.offsetWidth + "px";
    button.setAttribute("aria-busy", "true");
    button.setAttribute("aria-disabled", "true");
    button.replaceChildren(el("span", { class: "sc-ring", "aria-hidden": "true" }), el("span", { class: "sc-busy-words" }, words));
    button.addEventListener("click", ignore, true);
    try { return await (typeof work === "function" ? work() : work); }
    finally {
      button.removeEventListener("click", ignore, true);
      button.removeAttribute("aria-busy");
      button.removeAttribute("aria-disabled");
      button.style.minWidth = minWidth;
      button.replaceChildren(...before);
    }
  }

  /** Says what's wrong with a field, under it, and marks the field. No message takes the problem away. */
  function problem(field, message) {
    const holder = field.closest(".sc-field") || field.parentElement;
    let words = holder.querySelector(":scope > .sc-problem");
    const others = (field.getAttribute("aria-describedby") || "").split(/\s+/).filter(id => id && id !== words?.id);
    if (!message) words?.remove();
    else {
      if (!words) holder.append(words = el("p", { class: "sc-problem", role: "alert" }));
      if (words.textContent !== message) words.textContent = message;
      others.push(nameFor(words));
    }
    if (message) field.setAttribute("aria-invalid", "true"); else field.removeAttribute("aria-invalid");
    if (others.length) field.setAttribute("aria-describedby", others.join(" ")); else field.removeAttribute("aria-describedby");
  }

  window.SCParts = Object.freeze({ html, put, icon, money, day, time, when, sheet, confirm, toast, busy, problem });
})();
