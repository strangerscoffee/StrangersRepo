// Shared by the two independently loaded Admin workspaces. The same instance
// owns invoice, tab and report state across deep links, settings and history.
window.AdminTradeTools = function ({ install, isActive, api, html, raw, svg, put, openSheet, closeSheet, reload, toast, closePaymentHubReceipt }) {
  const $ = selector => document.querySelector(selector);
  const featureOptions = { api, html, raw, svg, put, openSheet, closeSheet, reload, toast, confirmAction, revealFigures };
  let generation = 0, invoiceUI, insightsUI, tabsUI;
  const field = (label, input) => html`<label class="field"><span class="fl">${label}</span>${input}</label>`;
  const money = (pence) => new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" }).format(pence / 100);
  const date = (ms) => new Date(ms).toLocaleString("en-GB", { timeZone: "Europe/London", year: "numeric", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const hubHref = (view, params) => "#payment-hub/" + view + (params ? "?" + new URLSearchParams(params) : "");
  async function confirmAction({ opener, ...options }) {
    // Reports can remove an import without the operator visiting Orders.
    // The shared confirmation dialog is only needed at that point.
    if (!window.SCWholesalePacking) {
      try {
        if (!await loadFeature("wh-confirm") || (opener && !opener.isConnected)) return false;
      } catch {
        toast("Confirmation couldn’t open. Reload Admin and try again.");
        return false;
      }
    }
    const packing = window.SCWholesalePacking;
    if (!packing?.confirmAction) {
      toast("Confirmation couldn’t open. Reload Admin and try again.");
      return false;
    }
    const approved = await packing.confirmAction(options);
    if (!approved && opener) requestAnimationFrame(() => {
      if (document.activeElement === document.body && opener.isConnected && !opener.disabled) {
        opener.focus({ preventScroll: true });
      }
    });
    return approved;
  }

  async function loadFeature(group) {
    const session = generation, route = location.hash;
    await window.SCAdminAssets.load(group);
    if (session !== generation || !isActive() || route !== location.hash) return false;
    if (group === "wh-invoices") invoiceUI ??= install(window.WholesaleInvoices, { ...featureOptions, closePaymentHubReceipt });
    if (group === "wh-insights") insightsUI ??= install(window.WholesaleInsights, featureOptions);
    if (group === "wh-tabs") tabsUI ??= install(window.WholesaleTabs, featureOptions);
    return true;
  }
  async function useInvoices() {
    if (!await loadFeature("wh-invoices")) return false;
    if (!invoiceUI) toast("Payment Hub couldn’t start. Reload Admin to try again.");
    return Boolean(invoiceUI);
  }
  const unavailable = (feature, inSheet = false) => html`<div class="group glass" role="alert"><div class="item has-action"><span class="tx">${feature} couldn’t start.</span><button class="btn soft" type="button" ${raw(inSheet ? 'data-sheet="reload-admin"' : 'data-act="reload-admin"')}>Reload Admin</button></div></div>`;
  const wholesaleMenus = ".w-print-menu[open], .ins-tools[open]";
  document.addEventListener("click", event => {
    for (const menu of document.querySelectorAll(wholesaleMenus)) {
      if (!menu.contains(event.target)) menu.open = false;
      else if (event.target.closest("[data-act]")) {
        menu.open = false;
        menu.querySelector("summary").focus({ preventScroll: true });
      }
    }
  });
  document.addEventListener("focusin", event => {
    for (const menu of document.querySelectorAll(wholesaleMenus)) if (!menu.contains(event.target)) menu.open = false;
  });
  document.addEventListener("keydown", event => {
    const menu = $(wholesaleMenus);
    if (event.key === "Escape" && menu) {
      menu.open = false;
      menu.querySelector("summary").focus({ preventScroll: true });
    }
  });
  // Hide figures (the owner's request, 23 Nov 2026): on Insights and Invoicing, one tap blurs sales, money, customer
  // names and charts on screen, for when someone's looking at the display. On this device only (localStorage
  // sc.admin.hideFigures), a screen shield rather than security: the data is still in the page.
  try { document.documentElement.toggleAttribute("data-hide-figures", localStorage.getItem("sc.admin.hideFigures") === "1"); } catch {}
  const figuresHidden = () => document.documentElement.hasAttribute("data-hide-figures");
  function privacyToggle(compact = false) {
    const on = figuresHidden();
    return html`<button class="${compact ? "ph-mast-privacy" : "btn soft"} w-privacy-toggle" type="button" data-act="wh-privacy" aria-pressed="${on ? "true" : "false"}" title="${on ? "Show figures (H)" : "Hide figures (H)"}">${raw(on
      ? '<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6 0 10 7 10 7a17 17 0 0 1-3.2 3.9M6.6 6.6C3.8 8.4 2 12 2 12s4 7 10 7a9.7 9.7 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>'
      : '<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>')}<span class="${compact ? "sc-sr-only" : ""}">${on ? "Figures hidden" : "Hide figures"}</span></button>`;
  }
  function setFiguresHidden(on, focusToggle = true) {
    try { if (on) localStorage.setItem("sc.admin.hideFigures", "1"); else localStorage.removeItem("sc.admin.hideFigures"); } catch {}
    document.documentElement.toggleAttribute("data-hide-figures", on);
    for (const button of document.querySelectorAll('[data-act="wh-privacy"]')) {
      const next = document.createElement("div");
      put(next, privacyToggle(button.classList.contains("ph-mast-privacy")));
      button.replaceWith(next.firstElementChild);
    }
    if (focusToggle) $('[data-act="wh-privacy"]')?.focus({ preventScroll: true });
    toast(on ? "Figures hidden on this screen" : "Figures shown");
  }
  function revealFigures() {
    setFiguresHidden(false, false);
    $("#sheetTitle")?.focus({ preventScroll: true });
  }
  // "H" switches it too (not while typing).
  document.addEventListener("keydown", (event) => {
    if (event.key.toLowerCase() !== "h" || event.metaKey || event.ctrlKey || event.altKey || !document.documentElement.hasAttribute("data-w-sensitive")) return;
    if (event.target.closest?.("input,textarea,select,[contenteditable]")) return;
    if (!document.querySelector('[data-act="wh-privacy"]')) return;
    event.preventDefault(); setFiguresHidden(!figuresHidden());
  });
  async function saveForm(form, work) {
    if (!form?.isConnected || form.dataset.whBusy) return;
    form.dataset.whBusy = "1";
    form.setAttribute("aria-busy", "true");
    const controls = [...form.querySelectorAll("button:enabled")];
    controls.forEach((button) => { button.disabled = true; });
    const error = form.querySelector("#wErr");
    if (error) error.textContent = "";
    try { await work(); }
    catch (problem) {
      if (form.isConnected && error) { error.textContent = problem.message; error.scrollIntoView({ block: "nearest" }); }
      else toast(problem.message);
    } finally {
      delete form.dataset.whBusy; form.removeAttribute("aria-busy");
      controls.forEach((button) => { if (button.isConnected) button.disabled = false; });
    }
  }

  return {
    featureOptions, field, money, date, hubHref, confirmAction, saveForm, privacyToggle, loadFeature, useInvoices, unavailable,
    get invoices() { return invoiceUI; },
    get insights() { return insightsUI; },
    get tabs() { return tabsUI; },
    clear() {
      generation++;
      invoiceUI?.clear();
      insightsUI?.clear();
      tabsUI?.clear();
    },
    searchInvoices: query => invoiceUI?.search(query),
    searchBillingAccounts: query => invoiceUI?.accountsSearch(query),
    invoicingChange: (...args) => invoiceUI?.workspaceChange(...args),
    submitInvoiceClose: form => invoiceUI?.submitClose(form),
    async act(name, id, el) {
      if (name === "wh-billing-account") { await invoiceUI?.openBillingAccount(id, closeSheet, undefined, { opener: el }); return; }
      if (name.startsWith("wh-invoice-")) { await invoiceUI?.act(name, id, el); return; }
      if (name.startsWith("wh-ins-")) { await insightsUI?.act(name, id); return; }
      if (name.startsWith("wh-tabs-")) { await tabsUI?.act(name, id, el); return; }
      if (name === "wh-privacy") { setFiguresHidden(!figuresHidden()); return; }
    },
  };
};
