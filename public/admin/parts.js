// Admin → account menu → Shared parts (#parts): every part from /shared/parts.css and /shared/parts.js in all four
// site feels, light and dark side by side, with every colour and how readable it is. It holds no data and saves nothing.
// The samples sit in a shadow root, so Admin's own older styles can't change how a part looks here.
window.AdminParts = {
  mount(root) {
    "use strict";
    const { html, put, icon, money, day, sheet, confirm, toast, busy, problem } = window.SCParts;
    const look = window.AdminPartsLook, { el } = window.SC;
    const SITES = [["shop", "Shop"], ["trade", "Wholesale"], ["staff", "Staff"], ["admin", "Admin"]];
    const MODES = [["light", "Light"], ["dark", "Dark"]];
    const PHOTO = "/wholesale/images/";
    const lifetime = new AbortController(), { signal } = lifetime;

    /* ---------- the samples ----------
     * id: makes a name that's used once on the page. site: which feel it's shown in.
     * A real page has <div class="sc-main"> and <nav class="sc-nav">. A sample of one can't be this page's main part or
     * menu, so here they're plain groups. */

    const field = (id, name, label, control, hint) => html`<div class="sc-field"><label class="sc-label" for="${id(name)}">${label}</label>
      ${hint && html`<p class="sc-hint" id="${id(name)}-hint">${hint}</p>`}${control}</div>`;
    const bags = (id, name, count) => html`<sc-stepper name="${id(name)}" value="${count}" label="Bags of ${name}"></sc-stepper>`;
    const sums = (delivery, total) => html`<dl class="sc-sums"><div><dt>Coffee</dt><dd>${money(19800)}</dd></div><div><dt>Delivery</dt><dd>${delivery}</dd></div>
      <div class="sc-sums-total"><dt>Total</dt><dd class="sc-figure">${total}</dd></div></dl>`;
    const basket = id => html`<ul class="sc-lines">${[["Rocko Mountain", "1 kg, beans", "rocko.webp", 4, 12000], ["Colombia", "250 g, medium grind", "colombia.webp", 6, 5400], ["Decaf", "250 g, beans", "decaf.webp", 2, 2400]].map(([name, size, photo, count, price]) => html`<li class="sc-line">
        <img class="sc-line-picture" src="${PHOTO}${photo}" alt=""><div class="sc-line-words"><span>${name}</span><span class="sc-quiet">${size}</span></div>
        ${bags(id, name, count)}<span class="sc-line-price">${money(price)}</span>
        <button class="sc-button" type="button" data-kind="plain" data-shape="icon" aria-label="Remove ${name}">${icon("bin")}</button></li>`)}</ul>`;
    const table = html`<div class="sc-table-box"><table class="sc-table" role="table">
      <thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">Order</th><th role="columnheader" scope="col">Placed</th><th role="columnheader" scope="col">Status</th><th role="columnheader" scope="col" data-number>Bags</th></tr></thead>
      <tbody role="rowgroup">${[["WS-1048", "2026-11-26", "Ready", "ok", 12], ["WS-1047", "2026-11-25", "Preparing", "warn", 6], ["WS-1041", "2026-11-24", "Dispatched", null, 24]].map(([order, date, status, tone, count]) => html`<tr role="row">
        <th role="rowheader" scope="row">${order}</th><td role="cell" data-label="Placed">${day(date)}</td><td role="cell" data-label="Status"><span class="sc-status" data-tone="${tone || "plain"}">${status}</span></td><td role="cell" data-label="Bags" data-number>${count}</td></tr>`)}</tbody></table></div>`;
    const orders = [["Norwich Bakery", "12 bags, due today", "Ready", "ok"], ["The Reading Room", "6 bags, due tomorrow", "Preparing", "warn"], ["Elm Hill Kitchen", "24 bags, due Friday", "New", "info"]];
    const rows = current => html`<ul class="sc-rows">${orders.map(([name, detail, status, tone], i) => html`<li><button class="sc-row" type="button" data-try="details" aria-current="${String(i === current)}">
      <span class="sc-row-words"><span>${name}</span><span class="sc-quiet">${detail}</span></span><span class="sc-status" data-tone="${tone}">${status}</span>${icon("next")}</button></li>`)}</ul>`;
    const header = (name, pages) => html`<header class="sc-header"><div class="sc-header-bar"><a class="sc-brand" href="#parts" data-stay><span class="sc-brand-mark"></span><span>${name}</span></a>
      <div class="sc-nav" role="group" aria-label="Menu">${pages.map(([, words], i) => html`<a href="#parts" data-stay aria-current="${i ? "false" : "page"}">${words}</a>`)}</div>
      <button class="sc-button" type="button" data-kind="plain" data-shape="icon" aria-label="Search">${icon("search")}</button>
      <sc-menu align="end"><button class="sc-button" type="button" data-kind="quiet" data-shape="icon" aria-label="Your account">${icon("person")}</button>
        <div class="sc-menu-list"><button type="button">Your details</button><button type="button">Settings</button><hr><button type="button">Sign out</button></div></sc-menu></div></header>`;
    const footer = pages => html`<div class="sc-bottom"><div class="sc-bottom-bar" role="group" aria-label="Bottom menu">${pages.map(([drawing, words, count], i) => html`<a href="#parts" data-stay aria-current="${i ? "false" : "page"}">${icon(drawing)}<span>${words}</span>${count && html`<span class="sc-count" role="img" aria-label="${count.join(" ")}">${count[0]}</span>`}</a>`)}</div></div>`;
    const SHOP = [["coffee", "Coffee"], ["orders", "Orders"], ["person", "Account"], ["basket", "Basket", [3, "bags"]]];
    const STAFF = [["orders", "Orders", [2, "new"]], ["person", "Customers"], ["basket", "Bags"], ["more", "More"]];

    const PARTS = [
      ["Words", "sc-page-title, sc-title, sc-heading, sc-lead, sc-quiet, sc-caption, sc-figure, sc-mono, sc-link", () => html`<p class="sc-caption">Fresh this week</p><h3 class="sc-page-title">Coffee for your counter</h3>
        <p class="sc-lead">Roasted in Norwich on Mondays and Thursdays.</p><h4 class="sc-title">This week’s order</h4><h5 class="sc-heading">Delivery to Elm Hill</h5>
        <p>Ordinary words, with <a class="sc-link" href="#parts" data-stay>a link</a> in the middle of them. <span class="sc-quiet">Quieter words for a hint.</span></p>
        <p class="sc-figure">${money(28440)}</p><p class="sc-mono">WS-20261126-48120</p>`],
      ["Panels", "sc-panel, with data-kind solid or inset", ({ site }) => html`<div class="sc-panel">${/shop|trade/.test(site) && html`<img class="sc-picture" src="${PHOTO}rocko.webp" alt="">`}
        <div><h4 class="sc-title">Rocko Mountain</h4><p class="sc-quiet">Ethiopia, natural process</p></div><p>Strawberry, dark chocolate and a long, sweet finish.</p>
        <div class="sc-panel" data-kind="inset"><p>Inset, for something inside a panel.</p></div></div><div class="sc-panel" data-kind="solid"><p>Solid, where nothing should show through.</p></div>`],
      ["Buttons", "sc-button, with data-kind quiet, plain, danger or remove, data-shape icon, data-size small and data-wide", () => html`<div class="sc-buttons"><button class="sc-button" type="button">Place order</button><button class="sc-button" type="button" data-kind="quiet">Order again</button><button class="sc-button" type="button" data-kind="plain">Not now</button></div>
        <div class="sc-buttons"><button class="sc-button" type="button" data-kind="danger">Remove</button><button class="sc-button" type="button" data-kind="remove">Remove for good</button><button class="sc-button" type="button" data-kind="quiet" data-shape="icon" aria-label="Add">${icon("plus")}</button><button class="sc-button" type="button" data-kind="quiet" data-size="small">Small</button></div>
        <div class="sc-buttons"><button class="sc-button" type="button" data-try="busy">Try saving</button><button class="sc-button" type="button" aria-busy="true" aria-disabled="true"><span class="sc-ring" aria-hidden="true"></span>Saving…</button><button class="sc-button" type="button" aria-busy="true" aria-disabled="true">Sending…</button><button class="sc-button" type="button" disabled>Not available</button></div>
        <button class="sc-button" type="button" data-wide>Right across</button>`],
      ["Fields", "sc-field, sc-label, sc-hint, sc-input, sc-select, sc-search and SCParts.problem()", ({ id }) => html`
        ${field(id, "name", "Business name", html`<input class="sc-input" id="${id("name")}" value="Norwich Bakery" autocomplete="off">`)}
        ${field(id, "email", "Email for orders", html`<input class="sc-input" id="${id("email")}" type="email" placeholder="you@example.com" aria-describedby="${id("email")}-hint" autocomplete="off">`, "We’ll send order updates here.")}
        <div class="sc-field"><label class="sc-label" for="${id("code")}">Postcode</label><input class="sc-input" id="${id("code")}" value="NR2" aria-invalid="true" aria-describedby="${id("code")}-problem" autocomplete="off"><p class="sc-problem" id="${id("code")}-problem">Enter the whole postcode, such as NR2 1DE.</p></div>
        ${field(id, "weight", "Weight in kg", html`<input class="sc-input" id="${id("weight")}" type="number" inputmode="decimal" min="0" step="0.1" value="2.5">`)}
        ${field(id, "grind", "Grind", html`<span class="sc-select"><select class="sc-input" id="${id("grind")}">${["Beans", "Fine, for espresso", "Medium, for filter", "Coarse, for cafetiere"].map(words => html`<option>${words}</option>`)}</select></span>`)}
        ${field(id, "day", "Delivery day", html`<span data-calendar-field><input class="sc-input" id="${id("day")}" type="date" value="2026-11-26"></span>`)}
        <span class="sc-search"><input class="sc-input" type="search" placeholder="Search coffees" aria-label="Search coffees"></span>
        ${field(id, "note", "Anything we should know?", html`<textarea class="sc-input" id="${id("note")}" rows="3">Please leave with the café next door if we’re closed.</textarea>`)}
        ${field(id, "off", "Account number", html`<input class="sc-input" id="${id("off")}" value="WS-204" disabled>`)}`],
      ["Ticks, radio buttons and switches", "sc-tick, with data-card for a box round it, and sc-switch", ({ id }) => html`<div>
        <label class="sc-tick"><input type="checkbox" checked><span>Remember this address</span></label><label class="sc-tick"><input type="checkbox"><span>Add a gift note<span class="sc-hint">Up to 200 characters</span></span></label>
        <label class="sc-tick"><input type="checkbox" checked disabled><span>Can’t be changed</span></label></div>
        <fieldset class="sc-stack"><legend class="sc-label">How you’ll get it</legend>${[["Delivery", "Free from £250"], ["Collect from the Roastery", "10 Dove Street, Norwich"]].map(([words, hint], i) => html`<label class="sc-tick" data-card><input type="radio" name="${id("way")}" ${i ? "" : "checked"}><span>${words}<span class="sc-hint">${hint}</span></span></label>`)}</fieldset>
        <div><label class="sc-switch"><span>Email me when it’s sent</span><input type="checkbox" role="switch" checked></label><label class="sc-switch"><span>Repeat this order</span><input type="checkbox" role="switch"></label></div>`],
      ["Status labels", "sc-status, with data-tone info, ok, warn or bad", () => html`<div class="sc-buttons">${[["Received"], ["Preparing", "warn"], ["Ready", "ok"], ["Needs a look", "bad"], ["New", "info"]].map(([words, tone]) => html`<span class="sc-status" data-tone="${tone || "plain"}">${words}</span>`)}</div>`],
      ["One choice of a few", "sc-choice, round radio buttons or buttons with aria-pressed, and data-kind boxes in a form", ({ id }) => html`<div class="sc-choice" role="radiogroup" aria-label="Bag size">${["250 g", "500 g", "1 kg"].map((size, i) => html`<label><input type="radio" name="${id("size")}" ${i === 2 ? "checked" : ""}><span>${size}</span></label>`)}</div>
        <div class="sc-choice" data-wide role="group" aria-label="View"><button type="button" data-press aria-pressed="true">List</button><button type="button" data-press aria-pressed="false">Calendar</button></div>
        <div class="sc-choice" data-kind="boxes" role="radiogroup" aria-label="How you’ll get it">${["Delivery", "Collect from the Roastery"].map((way, i) => html`<label><input type="radio" name="${id("how")}" ${i ? "" : "checked"}><span>${way}</span></label>`)}</div>`],
      ["Tabs", "<sc-tabs>", () => html`<sc-tabs label="My orders"><div class="sc-tab-row"><button type="button">Orders</button><button type="button">Standing orders</button><button type="button">Invoices</button></div>
        ${["Two orders on their way.", "Every two weeks, next on Thursday.", "Nothing to pay."].map(words => html`<div class="sc-tab-panel"><p>${words}</p></div>`)}</sc-tabs>`],
      ["Menu", "<sc-menu>, or sc-menu-list on a popover. menuitemradio is for one of a few, with a tick", ({ id }) => html`<sc-menu><button class="sc-button" type="button" data-kind="quiet">Actions${icon("down")}</button><div class="sc-menu-list"><button type="button">${icon("orders")}Print packing sheet</button><button type="button">${icon("tick")}Mark ready</button><button type="button" disabled>${icon("basket")}Order again</button><hr><button type="button" data-kind="danger" data-try="confirm">${icon("bin")}Remove order</button></div></sc-menu>
        <div class="sc-menu-list pp-still" data-open><button type="button" tabindex="-1">${icon("orders")}Print packing sheet</button><button type="button" tabindex="-1">${icon("tick")}Mark ready</button><button type="button" tabindex="-1" disabled>${icon("basket")}Order again</button><hr><button type="button" tabindex="-1" data-kind="danger">${icon("bin")}Remove order</button></div>
        <button class="sc-button" type="button" data-kind="quiet" popovertarget="${id("sort")}">Sort${icon("down")}</button><div class="sc-menu-list pp-popover" id="${id("sort")}" popover role="menu" aria-label="Sort">${[["Most popular"], ["Price, low to high", "For 1 kg"]].map(([words, more], i) => html`<button type="button" role="menuitemradio" aria-checked="${String(!i)}" data-check><span><strong>${words}</strong>${more && html`<span class="sc-hint">${more}</span>`}</span></button>`)}</div>`],
      ["Windows", "SCParts.sheet(), SCParts.confirm() and <sc-sheet>. data-kind glass shows the page through it, and data-scroll all keeps the head and foot in reach", ({ id }) => html`<div class="sc-buttons"><button class="sc-button" type="button" data-try="sheet">Open a window</button><button class="sc-button" type="button" data-kind="quiet" data-try="glass">Open a glass one</button><button class="sc-button" type="button" data-kind="danger" data-try="confirm">Ask first</button></div>
        <div class="sc-sheet pp-still"><header class="sc-sheet-head"><h2 class="sc-title">Change delivery day</h2><button class="sc-button" type="button" tabindex="-1" data-kind="quiet" data-shape="icon" aria-label="Close">${icon("close")}</button></header>
        <div class="sc-sheet-body">${field(id, "still", "Delivery day", html`<input class="sc-input" id="${id("still")}" type="date" value="2026-11-26" tabindex="-1">`)}</div>
        <footer class="sc-sheet-foot"><button class="sc-button" type="button" tabindex="-1" data-kind="quiet">Cancel</button><button class="sc-button" type="button" tabindex="-1">Save day</button></footer></div>`],
      ["Quantity", "<sc-stepper>, with zero for what 0 is called, or class sc-stepper for the look alone", ({ id }) => html`<div class="sc-side"><sc-stepper name="${id("bags")}" value="6" label="Bags"></sc-stepper><sc-stepper name="${id("out")}" value="0" zero="Left out" label="Bags of Decaf"></sc-stepper><sc-stepper name="${id("off")}" value="12" label="Bags of Colombia" disabled></sc-stepper>
        <div class="sc-stepper"><button type="button" aria-label="One bag fewer" disabled>${icon("minus")}</button><span class="sc-stepper-box"><input type="number" min="1" max="999" value="1" aria-label="Bags of Peru"></span><button type="button" aria-label="One bag more">${icon("plus")}</button></div>
        <div class="sc-stepper"><button type="button" aria-label="One bag fewer" disabled>${icon("minus")}</button><span class="sc-stepper-box"><input type="number" min="1" max="999" value="0" aria-label="Bags of Kenya" aria-invalid="true"></span><button type="button" aria-label="One bag more">${icon("plus")}</button></div></div>`],
      ["Short messages", "SCParts.toast()", () => html`<div class="sc-toast pp-still"><span>Rocko Mountain removed</span><button type="button" tabindex="-1">Undo</button></div><div class="sc-buttons"><button class="sc-button" type="button" data-kind="quiet" data-try="toast">Show one</button></div>`],
      ["Notices", "sc-notice, with data-tone ok, warn or bad, a picture of its own, or data-plain beside the thing it’s about", () => html`<div class="sc-notice"><strong>Christmas ordering</strong><p>Order by Thursday 17 December for delivery before Christmas.</p></div><div class="sc-notice" data-tone="ok"><p>Your order is on its way.</p></div>
        <div class="sc-notice" data-tone="warn"><strong>Two coffees have changed</strong><p>Check your basket before you order.</p></div><div class="sc-notice" data-tone="bad"><strong>That didn’t save</strong><p>Check your connection, then try again.</p><div class="sc-buttons"><button class="sc-button" type="button" data-size="small">Try again</button></div></div>
        <div class="sc-notice" data-tone="ok">${icon("coffee")}<p>Fresh coffee, roasted this morning.</p></div>
        ${[["Order by 2pm for the next roast."], ["Saved for this browser.", "ok"], ["Add 2 kg more to reach the minimum order.", "warn"], ["This order was cancelled.", "bad"]].map(([words, tone]) => html`<p class="sc-notice" data-tone="${tone || "info"}" data-plain>${words}</p>`)}`],
      ["Table", "sc-table-box round sc-table", () => table, "wide"],
      ["The same table in a small space", "Under 560px each row becomes a card.", () => table],
      ["Rows", "sc-rows round sc-row", () => rows(1)],
      ["Opens and closes", "sc-fold on a details element", () => html`<details class="sc-fold"><summary>Order details, 16 bags</summary><p>Ten bags of House Blend and six of Rocko Mountain.</p></details><details class="sc-fold sc-panel" data-kind="inset" open><summary>Change your password</summary><p>Your new password works straight away.</p></details>`],
      ["Progress", "sc-progress round a progress element", ({ id }) => html`<div class="sc-progress"><div><span id="${id("done")}">4 of 6 kg</span><span class="sc-quiet">2 kg to the minimum order</span></div><progress max="6" value="4" aria-labelledby="${id("done")}"></progress></div>`],
      ["Nothing here yet", "sc-empty", () => html`<div class="sc-panel"><div class="sc-empty">${icon("basket")}<h4 class="sc-heading">Your basket is empty</h4><p>Choose a coffee and it’ll wait for you here.</p><button class="sc-button" type="button">See coffees</button></div></div>`],
      ["Loading", "SC.skeleton(), and sc-loading, which core.js shows until the sign-in has been checked", () => html`<div data-loading></div><div class="sc-loading"><span class="sc-loading-logo" role="img" aria-label="Strangers Coffee"></span><span class="sc-loading-track" aria-hidden="true"></span><p>Opening your orders…</p></div>`],
      ["Basket", "sc-lines, sc-line, sc-sums and sc-total-bar", ({ id }) => html`<div class="sc-panel">${basket(id)}${sums("Free", money(19800))}</div>
        <div class="sc-total-bar"><div><span class="sc-quiet">12 bags, 6 kg</span><span class="sc-figure">${money(19800)}</span></div><button class="sc-button" type="button">Review order</button></div>`],
    ];
    const coffee = [["Rocko Mountain", "Ethiopia", "Strawberry and dark chocolate", "rocko.webp", 1350], ["Colombia", "Huila", "Caramel, orange and hazelnut", "colombia.webp", 1100], ["Campo das Vertentes", "Brazil", "Milk chocolate and almond", "campo.webp", 1050]];
    const FRAMES = [
      ["Shop page", "sc-page, sc-header, sc-main and sc-bottom round data-frame shop", ({ id, site }) => html`${header("Strangers Coffee", SHOP)}<div class="sc-main"><div class="sc-frame" data-frame="shop"><div class="sc-frame-head"><p class="sc-caption">Roasted in Norwich</p><h3 class="sc-page-title">Coffee</h3><p class="sc-lead">Roasted on Mondays and Thursdays, and with you a day or two later.</p></div>
        <div class="sc-cards">${coffee.map(([name, from, notes, photo, price]) => html`<article class="sc-panel">${/shop|trade/.test(site) && html`<img class="sc-picture" src="${PHOTO}${photo}" alt="">`}<div><h4 class="sc-title">${name}</h4><p class="sc-quiet">${from}</p></div><p>${notes}</p><div class="sc-side"><span class="sc-figure">${money(price)}</span><button class="sc-button sc-end" type="button">Add</button></div></article>`)}</div></div></div>${footer(SHOP)}`],
      ["List with details", "data-frame list. A phone shows one at a time: data-showing details", () => html`${header("Orders", STAFF)}<div class="sc-main"><div class="sc-frame" data-frame="list"><div class="sc-frame-head"><div class="sc-side"><h3 class="sc-page-title">Orders</h3><button class="sc-button sc-end" type="button">New order</button></div></div>
        ${rows(0)}<section class="sc-panel sc-frame-details" aria-label="Norwich Bakery"><button class="sc-button sc-frame-back" type="button" data-kind="quiet" data-size="small" data-try="list">${icon("back")}All orders</button><div class="sc-side"><h4 class="sc-title">Norwich Bakery</h4><span class="sc-status sc-end" data-tone="ok">Ready</span></div>${table}<div class="sc-buttons"><button class="sc-button" type="button">Mark dispatched</button><button class="sc-button" type="button" data-kind="quiet">Print</button></div></section></div></div>${footer(STAFF)}`],
      ["Form", "data-frame form", ({ id }) => html`${header("Strangers Wholesale", SHOP)}<div class="sc-main"><div class="sc-frame" data-frame="form"><div class="sc-frame-head"><h3 class="sc-page-title">Open an account</h3><p class="sc-lead">Tell us about your business and we’ll reply within a day.</p></div><div class="sc-panel">
        ${field(id, "f-name", "Business name", html`<input class="sc-input" id="${id("f-name")}" autocomplete="off">`)}${field(id, "f-email", "Email", html`<input class="sc-input" id="${id("f-email")}" type="email" autocomplete="off">`, "For orders and invoices.")}${field(id, "f-address", "Address", html`<textarea class="sc-input" id="${id("f-address")}" rows="3"></textarea>`)}
        <label class="sc-tick"><input type="checkbox"><span>I’ve read the terms</span></label><button class="sc-button" type="button" data-wide data-try="check" data-field="${id("f-name")}">Send request</button></div></div></div>`],
      ["Checkout", "data-frame checkout, with the total bar in reach", ({ id }) => html`${header("Strangers Coffee", SHOP)}<div class="sc-main"><div class="sc-frame" data-frame="checkout"><div class="sc-frame-head"><h3 class="sc-page-title">Checkout</h3></div><div class="sc-stack"><section class="sc-panel"><h4 class="sc-title">Your basket</h4>${basket(id)}</section>
        <section class="sc-panel"><h4 class="sc-title">Where to</h4>${field(id, "c-address", "Address", html`<textarea class="sc-input" id="${id("c-address")}" rows="2">10 Dove Street, Norwich</textarea>`)}${field(id, "c-code", "Postcode", html`<input class="sc-input" id="${id("c-code")}" value="NR2 1DE" autocomplete="off">`)}</section></div>
        <aside class="sc-panel sc-frame-aside" aria-label="Summary"><h4 class="sc-title">Summary</h4>${sums(money(744), money(20544))}<button class="sc-button" type="button" data-wide data-only="wide" data-try="busy">Pay now</button></aside></div><div class="sc-total-bar pp-after" data-only="narrow"><div><span class="sc-quiet">12 bags, 6 kg</span><span class="sc-figure">${money(20544)}</span></div><button class="sc-button" type="button" data-try="busy">Pay now</button></div></div>`],
    ];
    const WIDTHS = { phone: ["Phone", 375, 1, 680], ipad: ["iPad", 820, .6, 620], desktop: ["Desktop", 1240, .44, 420] };

    /* ---------- the page ---------- */

    const shadow = root.attachShadow({ mode: "open" });
    // The same files the page itself has just loaded, by the same fingerprinted addresses.
    const styles = ["/shared/tokens.css", "/shared/parts.css", "/admin/parts.css"].map(path => [...document.styleSheets].find(sheet => sheet.href && new URL(sheet.href).pathname.endsWith(path)));
    const links = styles.map(sheet => el("link", { rel: "stylesheet", href: sheet.href }));
    const picked = { site: "all", width: "phone" };
    const anchor = words => "pp-" + words.toLowerCase().replace(/[^a-z]+/g, "-");
    const page = el("div", { class: "sc-ui pp", "data-site": "admin" });
    const names = [["Colours"], ["Sizes"], ...PARTS, ...FRAMES].map(([name]) => name);
    let made = 0;
    const pane = (inside, site, mode, kind, name) => {
      const each = ++made, wide = kind === "frame";
      return html`<div class="${wide ? "sc-page" : "sc-ui"} pp-pane pp-${mode}" data-site="${site}" role="group" aria-label="${name}">${inside({ id: name => `pp-${each}-${name.toLowerCase().replaceAll(" ", "-")}`, site })}</div>`;
    };
    const section = ([name, note], inside) => html`<section class="pp-section" id="${anchor(name)}" tabindex="-1" aria-labelledby="${anchor(name)}-name"><div class="pp-about"><h2 class="sc-title" id="${anchor(name)}-name">${name}</h2><p class="sc-quiet">${note}</p></div>${inside}</section>`;
    const sites = () => SITES.filter(([site]) => picked.site === "all" || picked.site === site);
    const samples = (part, kind = "part") => section(part, sites().map(([site, siteName]) => html`<div class="pp-row"><h3 class="sc-caption">${siteName}</h3><div class="pp-pair" data-kind="${kind}">${MODES.map(([mode, words]) => html`<div class="pp-cell">${kind === "frame" ? html`<div class="pp-screen">${pane(part[2], site, mode, kind, `${part[0]}, ${siteName}, ${words.toLowerCase()}`)}</div>` : pane(part[2], site, mode, kind, `${part[0]}, ${siteName}, ${words.toLowerCase()}`)}</div>`)}</div></div>`));

    /* Each colour's value comes from the stylesheet itself, so what's listed is what people see. */
    const values = { light: new Map(), dark: new Map() };
    const DARK = ':root[data-theme="dark"]';
    function read(rules, mode, selector) {
      for (const rule of rules) {
        if (rule instanceof CSSMediaRule && (/prefers-color-scheme/.test(rule.conditionText) || !matchMedia(rule.conditionText).matches)) continue;
        if (rule instanceof CSSSupportsRule && !CSS.supports(rule.conditionText)) continue;
        if (rule.selectorText?.split(",").some(part => part.trim().replaceAll("'", '"') === selector)) {
          for (const name of rule.style) values[mode].set(name, rule.style.getPropertyValue(name).trim());
        } else if (rule.cssRules) read(rule.cssRules, mode, selector);
      }
    }
    const shown = ["--sc-ambient", ...[...look.colours, ...look.materials].map(({ name }) => name)];
    /** Holds light or dark still inside a sample, whatever the page round it is doing. */
    function fixModes() {
      const sheet = new CSSStyleSheet();
      for (const [mode] of MODES) {
        values[mode].clear();
        read(styles[0].cssRules, mode, ":root");
        if (mode === "dark") read(styles[0].cssRules, mode, DARK);
        const { style } = sheet.cssRules[sheet.insertRule(`.pp-${mode}{color-scheme:${mode}}`)];
        for (const name of shown) style.setProperty(name, values[mode].get(name));
      }
      shadow.adoptedStyleSheets = [sheet];
    }

    const score = found => found ? html`<strong>${found[0].toFixed(2)} to 1</strong> ${found[1]}` : "For decoration only";
    const colours = () => section(["Colours", "Each one’s value, and the lowest score of everything it’s used with. Words need 4.5 to 1. Borders, switches and the keyboard ring need 3 to 1."], html`<ul class="pp-colours">${look.colours.map(colour => html`<li class="sc-panel" data-kind="solid"><div><h3 class="sc-heading sc-mono">${colour.name}</h3><p class="sc-quiet">${colour.use}</p></div>
      <div class="pp-swatches">${MODES.map(([mode, words]) => html`<div><div class="pp-swatch pp-${mode}" data-kind="${colour.kind}" data-colour="${colour.name}"><span>${/mark|trim/.test(colour.kind) ? "" : "Aa"}</span></div><p class="sc-quiet">${words}<br><span class="sc-mono">${values[mode].get(colour.name)}</span><br>${score(colour[mode])}</p></div>`)}</div></li>`)}</ul>`);
    const sizes = () => section(["Sizes", "What each site sets for itself, and the text sizes they share."], html`<div class="sc-table-box"><table class="sc-table" role="table"><thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">For</th>${SITES.map(([, words]) => html`<th role="columnheader" scope="col" data-number>${words}</th>`)}</tr></thead><tbody role="rowgroup">${look.feel.map(({ name, use }) => html`<tr role="row"><th role="rowheader" scope="row">${use[0].toUpperCase() + use.slice(1)}<br><span class="sc-mono sc-quiet">${name}</span></th>${SITES.map(([site, words]) => html`<td role="cell" data-label="${words}" data-number><span data-feel="${name}" data-site="${site}"></span></td>`)}</tr>`)}</tbody></table></div>
      <div class="sc-panel" data-kind="solid">${look.type.map(({ name, use }) => html`<div class="pp-type"><p data-type="${name}">${use[0].toUpperCase() + use.slice(1)}</p><p class="sc-quiet sc-mono">${name}</p></div>`)}</div>`);

    function draw() {
      made = 0;
      const list = page.querySelector(".pp-list");
      put(list, [colours(), sizes(), ...PARTS.map(part => samples(part, part[3])), section(["Whole pages", "Four ways to lay a page out. On a phone the menu sits at the bottom."], html`<div class="sc-choice" role="radiogroup" aria-label="Screen">${Object.entries(WIDTHS).map(([key, [words]]) => html`<label><input type="radio" name="pp-width" value="${key}" ${key === picked.width ? "checked" : ""}><span>${words}</span></label>`)}</div>`), ...FRAMES.map(part => samples(part, "frame"))]);
      for (const swatch of list.querySelectorAll("[data-colour]")) swatch.firstChild.style.setProperty(/text|mark/.test(swatch.dataset.kind) ? "color" : "background", `var(${swatch.dataset.colour})`);
      for (const cell of list.querySelectorAll("[data-feel]")) cell.textContent = getComputedStyle(cell).getPropertyValue(cell.dataset.feel).trim().replace(/^([\d.]+)rem$/, (_, size) => size * 16 + "px");
      for (const words of list.querySelectorAll("[data-type]")) words.style.setProperty("font-size", `var(${words.dataset.type})`);
      for (const place of list.querySelectorAll("[data-loading]")) place.replaceWith(window.SC.skeleton({ rows: 2, label: "A sample of loading" }));
      resize();
    }
    function resize() {
      const [, width, zoom, height] = WIDTHS[picked.width];
      page.dataset.width = picked.width;
      page.style.setProperty("--pp-width", width + "px");
      page.style.setProperty("--pp-zoom", zoom);
      page.style.setProperty("--pp-height", height + "px");
    }

    const TRY = {
      busy: button => busy(button, new Promise(done => { setTimeout(done, 1600); })),
      toast: () => toast("Rocko Mountain removed", ["Undo", () => toast("Put back")]),
      async confirm(button, host) {
        if (await confirm({ title: "Remove this order?", text: "It’s only a sample, so nothing will go.", yes: "Remove order", no: "Keep it", danger: true, host })) toast("Nothing was removed. It’s only a sample.");
      },
      sheet(button, host) {
        const id = name => "pp-open-" + name;
        const save = el("button", { class: "sc-button", type: "button", onclick: () => opened.close("saved") }, "Save day");
        const opened = sheet({
          title: "Change delivery day", host, ask: true,
          body: html`<p>Change something, then close it, to see it ask first.</p>${field(id, "day", "Delivery day", html`<span data-calendar-field><input class="sc-input" id="${id("day")}" type="date" value="2026-11-26"></span>`)}${field(id, "note", "Note for the driver", html`<textarea class="sc-input" id="${id("note")}" rows="3"></textarea>`)}`,
          foot: [el("button", { class: "sc-button", type: "button", "data-kind": "quiet", "data-close": "" }, "Cancel"), save],
        });
      },
      // The page's own <dialog>, for one that's written into the page and only needs the look.
      glass(button, host) {
        const shut = event => event.target.closest("dialog").close();
        const box = el("dialog", { class: "sc-sheet", "data-kind": "glass", "data-scroll": "all", "aria-labelledby": "pp-glass-title", onclose: () => { box.remove(); button.focus(); } });
        put(box, html`<header class="sc-sheet-head"><h2 class="sc-title" id="pp-glass-title">Our terms</h2><button class="sc-button" type="button" data-shut data-kind="quiet" data-shape="icon" aria-label="Close">${icon("close")}</button></header>
          <div class="sc-sheet-body">${Array.from({ length: 12 }, (_, i) => html`<p>${i + 1}. A sample of words long enough to scroll, with the head and the foot staying where they are.</p>`)}</div><footer class="sc-sheet-foot"><button class="sc-button" type="button" data-shut>Done</button></footer>`);
        for (const each of box.querySelectorAll("[data-shut]")) each.addEventListener("click", shut);
        host.append(box); box.showModal();
      },
      details: button => button.closest("[data-frame=list]")?.setAttribute("data-showing", "details"),
      list: button => button.closest("[data-frame=list]").removeAttribute("data-showing"),
      go() {
        const to = shadow.getElementById(anchor(shadow.getElementById("pp-go").value));
        to?.focus({ preventScroll: true });
        to?.scrollIntoView();
      },
      check: button => { const name = shadow.getElementById(button.dataset.field); problem(name, name.value.trim() ? "" : "Enter your business’s name."); if (!name.value.trim()) name.focus(); },
    };
    page.addEventListener("click", event => {
      if (event.target.closest("[data-stay]")) event.preventDefault();
      const button = event.target.closest("[data-try]");
      if (button) void TRY[button.dataset.try](button, button.closest(".pp-pane"));
      const press = event.target.closest("[data-press]");
      const check = event.target.closest("[data-check]");
      if (check) { for (const each of check.parentNode.children) each.setAttribute("aria-checked", String(each === check)); check.parentNode.hidePopover(); }
      if (press) for (const each of press.parentNode.children) each.setAttribute("aria-pressed", String(each === press));
    });
    page.addEventListener("change", event => {
      const { target } = event;
      if (target.id === "pp-site") { picked.site = target.value; draw(); }
      else if (target.name === "pp-width") { picked.width = target.value; resize(); }
    });

    put(page, html`<div class="pp-tools" role="group" aria-label="Choose what to see"><div class="sc-field"><label class="sc-label" for="pp-site">Show</label><span class="sc-select"><select class="sc-input" id="pp-site"><option value="all">All four sites</option>${SITES.map(([site, words]) => html`<option value="${site}">${words}</option>`)}</select></span></div>
      <div class="sc-field"><label class="sc-label" for="pp-go">Go to</label><span class="sc-select"><select class="sc-input" id="pp-go">${names.map(name => html`<option>${name}</option>`)}</select></span></div><button class="sc-button" type="button" data-kind="quiet" data-try="go" aria-label="Go to that part">Go</button></div><div class="pp-list"></div>`);
    shadow.append(...links, page);
    page.hidden = true;
    const ready = Promise.all(links.map(link => new Promise(done => { link.onload = link.onerror = done; }))).then(() => {
      if (signal.aborted) return;
      fixModes(); draw();
      page.hidden = false;
      for (const query of ["(prefers-contrast: more)", "(prefers-reduced-transparency: reduce)", "(forced-colors: active)"]) matchMedia(query).addEventListener("change", () => { fixModes(); draw(); }, { signal });
      matchMedia("(any-pointer: coarse)").addEventListener("change", draw, { signal });
    });
    return { ready, dispose() { lifetime.abort(); shadow.replaceChildren(); } };
  },
};
