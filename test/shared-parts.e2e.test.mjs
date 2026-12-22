// The shared parts (public/shared/parts.css and parts.js): every moving part by keyboard and by touch, in all three
// ways our pages are made (plain HTML, SC.el and Admin's html``), under a content policy stricter than any site's; four
// widths in light and dark; less movement; hostile words; redrawing; and the private Shared parts page in Admin.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE, ROOT } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }

const SHOTS = process.env.PARTS_SCREENSHOT_DIR;
const shot = (page, name) => SHOTS && page.screenshot({ path: `${SHOTS}/${name}.png` });
const file = path => readFileSync(new URL("public" + path, "file://" + (ROOT.endsWith("/") ? ROOT : ROOT + "/")));
const HOSTILE = `<img src=x onerror="window.hurt=1"><b>"bold"</b> & 'more'`;
const WIDTHS = [320, 390, 820, 1440], SITES = ["shop", "trade", "staff", "admin"];

/* ---------- small pages to try the parts on ---------- */

const FILES = '<script src="/shared/focus.js"></script><script src="/shared/core.js"></script><script src="/shared/parts.js"></script>';
const page = (body, { scripts = [], early = "", theme = "", site = "trade", css = "/shared/parts.css" } = {}) => `<!doctype html><html lang="en-GB" data-site="${site}"${theme && ` data-theme="${theme}"`}><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Parts</title><link rel="stylesheet" href="/shared/tokens.css"><link rel="stylesheet" href="${css}">${early}</head>
<body>${body}${FILES}${scripts.map(src => `<script src="${src}"></script>`).join("")}</body></html>`;

/** The same small page, however it's made. */
const PARTS = `<form id="form"><sc-stepper id="bags" name="bags" value="6" label="Bags of Rocko Mountain" zero="Left out"></sc-stepper></form>
<sc-tabs id="tabs" label="My orders"><div class="sc-tab-row"><button type="button">Orders</button><button type="button">Standing orders</button><button type="button">Invoices</button></div>
<div class="sc-tab-panel">Two on their way</div><div class="sc-tab-panel">Every two weeks</div><div class="sc-tab-panel">Nothing to pay</div></sc-tabs>
<sc-menu id="menu"><button class="sc-button" type="button">Actions</button><div class="sc-menu-list"><button type="button" data-does="print">Print packing sheet</button><button type="button" disabled>Order again</button><button type="button" data-does="ready">Mark ready</button><hr><button type="button" data-does="remove" data-kind="danger">Remove order</button></div></sc-menu>
<button class="sc-button" id="change" type="button">Change day</button>
<sc-sheet id="sheet" ask="Leave without saving the day?"><dialog><header class="sc-sheet-head"><h2 class="sc-title">Delivery day</h2><button class="sc-button" type="button" data-close data-shape="icon" aria-label="Close">x</button></header>
<div class="sc-sheet-body"><div class="sc-field"><label class="sc-label" for="note">Note</label><input class="sc-input" id="note"></div></div><footer class="sc-sheet-foot"><button class="sc-button" type="button" data-close="cancel" data-kind="quiet">Cancel</button><button class="sc-button" type="button" id="save">Save day</button></footer></dialog></sc-sheet>
<p id="log"></p>`;
const inMain = body => `<div class="sc-page"><main class="sc-main" id="main" tabindex="-1"><div class="sc-stack" id="parts">${body}</div></main></div>`;
// What a page does with them. It listens from above, as ours do, so it carries on after a redraw.
const USE = `
window.log = [];
const say = words => { log.push(words); document.querySelector("#log").textContent = log.join("|"); };
addEventListener("change", event => { if (event.target.name === "bags") say("bags " + event.target.closest("sc-stepper").value); });
addEventListener("sc-tab", event => say("tab " + event.detail.index));
addEventListener("sc-close", event => { if (event.target.id === "sheet") say("closed " + event.detail.answer); });
addEventListener("click", event => {
  const does = event.target.closest("[data-does]")?.dataset.does;
  if (does) say(does + " " + document.activeElement.textContent + " " + document.querySelector("#menu>button").getAttribute("aria-expanded"));
  if (event.target.id === "change") document.querySelector("#sheet").open();
  if (event.target.id === "save") { document.querySelector("#sheet").saved(); document.querySelector("#sheet").leave("saved"); }
});`;
// Admin's own html\`\` and put(), taken from admin.js so this can't drift from what Admin really does.
const admin = file("/admin/admin.js").toString();
const adminTemplate = admin.slice(admin.indexOf("  const RAW ="), admin.indexOf("  const P = {"));
const MADE = {
  "raw HTML": { body: inMain(PARTS), scripts: ["/use.js"] },
  // Every element made one at a time with SC.el, as the rota and staff orders do.
  "SC.el": { body: inMain(""), scripts: ["/use.js", "/with-el.js"] },
  "Admin's html": { body: inMain(""), scripts: ["/use.js", "/with-html.js"] },
};
const scripts = {
  "/use.js": USE,
  "/with-el.js": `{
    const copy = node => node.nodeType === 3 ? node.data : SC.el(node.localName, Object.fromEntries([...node.attributes].map(({ name, value }) => [name, value])), ...[...node.childNodes].map(copy));
    window.draw = () => document.querySelector("#parts").replaceChildren(...[...new DOMParser().parseFromString(${JSON.stringify(PARTS)}, "text/html").body.childNodes].map(copy));
    draw();
  }`,
  "/with-html.js": `{ ${adminTemplate}
    window.adminHtml = html;
    window.draw = () => put(document.querySelector("#parts"), html\`${PARTS}\`);
    draw();
  }`,
  "/early.js": "",
  // What a browser without container queries makes of the stylesheet: it drops those rules and keeps the ones for itself.
  get "/older.css"() {
    const sheet = file("/shared/parts.css").toString();
    let kept = "";
    for (let at = 0; ;) {
      const from = sheet.indexOf("@container", at);
      if (from < 0) { kept += sheet.slice(at); break; }
      kept += sheet.slice(at, from);
      let open = 0, end = sheet.indexOf("{", from);
      do { if (sheet[end] === "{") open++; if (sheet[end] === "}") open--; end++; } while (open);
      at = end;
    }
    return kept.replace("@supports not (container-type:inline-size)", "@supports (display:block)");
  },
};

const words = site => `<header class="sc-header"><div class="sc-header-bar"><a class="sc-brand" href="#x"><span class="sc-brand-mark"></span><span>Strangers Coffee Company</span></a><nav class="sc-nav" aria-label="Main"><a href="#x" aria-current="page">Coffee</a><a href="#x">Orders</a></nav><button class="sc-button" data-kind="quiet" data-shape="icon" type="button" aria-label="Account">A</button></div></header>
<main class="sc-main"><div class="sc-frame" data-frame="checkout"><div class="sc-frame-head"><p class="sc-caption">Roasted in Norwich</p><h1 class="sc-page-title">Your basket and everything in it</h1><p class="sc-lead">Roasted on Mondays and Thursdays.</p></div>
<div class="sc-stack"><section class="sc-panel"><h2 class="sc-title">Basket</h2><ul class="sc-lines">${[1, 2].map(n => `<li class="sc-line"><img class="sc-line-picture" src="/wholesale/images/rocko.webp" alt=""><div class="sc-line-words"><span>Ethiopia Rocko Mountain Reserve</span><span class="sc-quiet">1 kg, medium grind</span></div><sc-stepper name="line-${n}" value="999" zero="Left out" label="Bags"></sc-stepper><span class="sc-line-price">£29,970.00</span><button class="sc-button" type="button" data-kind="plain" data-shape="icon" aria-label="Remove">x</button></li>`).join("")}</ul></section>
<div class="sc-panel"><div class="sc-field"><label class="sc-label" for="name">Business</label><p class="sc-hint">As it is on the door</p><input class="sc-input" id="name" placeholder="Name"><p class="sc-problem">Enter a name.</p></div><span class="sc-select"><select class="sc-input" aria-label="Grind"><option>Coarse, for cafetieres and batch brewers of every size</option></select></span><span data-calendar-field><input class="sc-input" type="date" aria-label="Day"></span><span class="sc-search"><input class="sc-input" type="search" aria-label="Search"></span><textarea class="sc-input" aria-label="Note"></textarea>
<label class="sc-tick"><input type="checkbox" checked><span>Remember this<span class="sc-hint">On this device</span></span></label><label class="sc-tick" data-card><input type="radio" name="way" checked><span>Delivery</span></label><label class="sc-switch"><span>Email me when it’s sent</span><input type="checkbox" role="switch" checked></label></div>
<div class="sc-choice" role="radiogroup" aria-label="Bag size"><label><input type="radio" name="size" checked><span>250 g</span></label><label><input type="radio" name="size"><span>1 kg</span></label></div>
<sc-tabs label="Orders"><div class="sc-tab-row"><button type="button">Orders</button><button type="button">Standing orders</button><button type="button">Invoices</button><button type="button">Business details</button></div>${"<div class='sc-tab-panel'>Words</div>".repeat(4)}</sc-tabs>
<div class="sc-buttons"><button class="sc-button" type="button">Place order</button><button class="sc-button" type="button" data-kind="quiet" data-size="small">Small</button><button class="sc-button" type="button" data-kind="danger">Remove</button><button class="sc-button" type="button" disabled>Not yet</button></div>
<div class="sc-notice" data-tone="warn"><strong>Two coffees have changed</strong><p>Check your basket.</p></div><div class="sc-buttons"><span class="sc-status" data-tone="ok">Ready</span><span class="sc-status" data-tone="bad">Overdue</span></div>
<div class="sc-table-box"><table class="sc-table" role="table"><thead><tr><th>Order</th><th>Placed</th><th data-number>Bags</th></tr></thead><tbody><tr id="row"><th scope="row">WS-20261126-48120</th><td data-label="Placed">Thu 26 Nov</td><td data-label="Bags" data-number>12</td></tr></tbody></table></div>
<ul class="sc-rows"><li><button class="sc-row" type="button" aria-current="true"><span class="sc-row-words"><span>Norwich Bakery and Delicatessen</span><span class="sc-quiet">12 bags</span></span><span class="sc-status" data-tone="warn">Preparing</span></button></li></ul>
<div class="sc-progress"><div><span>4 of 6 kg</span></div><progress max="6" value="4" aria-label="4 of 6 kg"></progress></div><div class="sc-empty"><h2 class="sc-heading">Nothing here yet</h2><p>Choose a coffee.</p></div></div>
<aside class="sc-panel sc-frame-aside"><dl class="sc-sums"><div><dt>Coffee</dt><dd>£59,940.00</dd></div><div class="sc-sums-total"><dt>Total</dt><dd class="sc-figure">£59,940.00</dd></div></dl></aside></div>
<div class="sc-total-bar" data-only="narrow"><div><span class="sc-quiet">1,998 bags</span><span class="sc-figure">£59,940.00</span></div><button class="sc-button" type="button">Review order</button></div></main>
<div class="sc-bottom"><nav class="sc-bottom-bar" aria-label="Bottom"><a href="#x" aria-current="page">Coffee</a><a href="#x">Orders</a><a href="#x">Account</a><a href="#x">Basket<span class="sc-count">12</span></a></nav></div>`.replaceAll("SITE", site);

let site, base, browser;
const TYPES = { css: "text/css", js: "text/javascript", svg: "image/svg+xml", webp: "image/webp", html: "text/html" };
before(async () => {
  site = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url, "http://x");
    const look = { site: searchParams.get("site") || "trade", theme: searchParams.get("theme") || "", ...(searchParams.has("older") && { css: "/older.css" }) };
    const made = MADE[searchParams.get("made")];
    const made2 = { "/made": () => page(made.body, { ...made, ...look }), "/words": () => page(`<div class="sc-page">${words(look.site)}</div>`, look), "/empty": () => page(inMain(""), look),
      "/early": () => page(inMain(PARTS), { ...look, scripts: ["/use.js"], early: FILES }) }[pathname];
    let body, type = "html";
    try { body = made2 ? made2() : scripts[pathname] ?? file(pathname); } catch { response.writeHead(404).end(); return; }
    if (!made2) type = pathname.split(".").at(-1);
    response.writeHead(200, { "content-type": TYPES[type] + ";charset=utf-8", "cache-control": "no-store",
      // The old pages in one test have their own needs. Ours get nothing they don't have to have: no inline styles either.
      "content-security-policy": made2 ? "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'" : "default-src 'self' 'unsafe-inline' data:" });
    response.end(body);
  });
  await new Promise(done => site.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${site.address().port}`;
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); site?.closeAllConnections(); site?.close(); });

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const DESK = { viewport: { width: 1440, height: 900 } };
/** Opens a page, runs the check, and fails on any script error or anything the content policy stopped. */
async function on(path, options, check) {
  const context = await browser.newContext(options), p = await context.newPage(), problems = [];
  p.on("pageerror", error => problems.push(String(error)));
  p.on("console", message => { if (message.type() === "error") problems.push(message.text()); });
  await p.addInitScript(() => {
    // How many listeners the page and window still have, counting the ones that ended with a signal.
    const { addEventListener: add, removeEventListener: remove } = EventTarget.prototype;
    window.listening = 0;
    const held = new Map();
    const key = (type, options) => type + ":" + !!(options === true || options?.capture);
    EventTarget.prototype.addEventListener = function (type, run, options) {
      if (run && (this === document || this === window || this === undefined)) {
        const mine = held.get(run) || held.set(run, new Set()).get(run), name = key(type, options);
        if (!mine.has(name) && !options?.signal?.aborted) {
          mine.add(name); window.listening++;
          const end = () => { if (mine.delete(name)) window.listening--; };
          if (options?.signal) add.call(options.signal, "abort", end);
          if (options?.once) add.call(this ?? window, type, end, { once: true });
        }
      }
      return add.call(this ?? window, type, run, options);
    };
    EventTarget.prototype.removeEventListener = function (type, run, options) {
      if (held.get(run)?.delete(key(type, options))) window.listening--;
      return remove.call(this ?? window, type, run, options);
    };
  });
  try {
    await p.goto(path.startsWith("http") ? path : base + path);
    await check(p, context);
    assert.deepEqual(problems, [], "no script errors, and nothing the content policy refused");
  } finally { await context.close(); }
}
const focusIs = (p, selector) => p.waitForFunction(selector => document.activeElement?.matches(selector), selector, { timeout: 3000 });
const said = (p, words) => p.waitForFunction(words => log.at(-1) === words, words, { timeout: 3000 }).catch(async () => assert.equal(await p.evaluate(() => log.join("|")), words));
const sideways = p => p.evaluate(() => {
  const wide = document.documentElement.clientWidth;
  return { over: document.documentElement.scrollWidth - wide, who: [...document.querySelectorAll("body *")].filter(e => e.getClientRects().length && e.getBoundingClientRect().right > wide + 1 && !e.closest(".sc-tab-row,.sc-table-box")).map(e => e.className || e.localName).slice(0, 5) };
});

/* ---------- each moving part, each way of making it ---------- */

for (const name of Object.keys(MADE)) describe(`made with ${name}`, () => {
  const path = "/made?made=" + encodeURIComponent(name);

  test("by keyboard", () => on(path, DESK, async p => {
    const input = p.getByRole("spinbutton", { name: "Bags of Rocko Mountain" });
    // Quantity: arrows, page keys, typing, the limits, and what 0 is called.
    await p.keyboard.press("Tab"); await p.keyboard.press("Tab");
    await focusIs(p, "#bags input");
    assert.equal(await input.evaluate(e => getComputedStyle(e).outlineStyle), "solid", "the keyboard ring shows");
    await p.keyboard.press("ArrowUp"); await said(p, "bags 7");
    await p.keyboard.press("PageUp"); await said(p, "bags 17");
    await input.fill("12000"); await p.keyboard.press("Tab"); await said(p, "bags 999");
    assert.equal(await input.inputValue(), "999");
    assert.equal(await p.locator("#bags button").last().getAttribute("aria-disabled"), "true");
    await focusIs(p, "#bags button:last-child");
    await p.keyboard.press("Enter");
    assert.equal(await input.inputValue(), "999", "it stops at 999, and the button keeps the focus");
    await focusIs(p, "#bags button:last-child");
    await input.fill(""); await p.keyboard.press("Tab");
    assert.equal(await input.inputValue(), "999", "left empty, it keeps the last number");
    await input.fill("0"); await p.keyboard.press("Tab"); await said(p, "bags 0");
    assert.equal(await input.getAttribute("aria-valuetext"), "Left out");
    await p.locator(".sc-stepper-zero").getByText("Left out").waitFor();
    assert.equal(await p.evaluate(() => new FormData(document.querySelector("#form")).get("bags")), "0", "a form reads it by name");

    // Tabs: one stop for Tab, arrows between them, round the ends.
    await p.getByRole("tab", { name: "Orders", exact: true }).focus();
    await p.keyboard.press("ArrowRight"); await said(p, "tab 1");
    await p.getByRole("tabpanel", { name: "Standing orders" }).getByText("Every two weeks").waitFor();
    await p.keyboard.press("End"); await said(p, "tab 2");
    await p.keyboard.press("ArrowRight"); await said(p, "tab 0");
    assert.equal(await p.locator("#tabs [role=tab][tabindex='0']").count(), 1);
    assert.equal(await p.locator("#tabs .sc-tab-panel:visible").count(), 1);
    await p.keyboard.press("Tab"); await focusIs(p, "[role=tabpanel]");

    // Menu: arrows skip what's switched off, letters jump, Escape gives the focus back.
    await p.keyboard.press("Tab"); await focusIs(p, "#menu>button");
    await p.keyboard.press("ArrowDown"); await focusIs(p, "[data-does=print]");
    assert.equal(await p.getByRole("button", { name: "Actions" }).getAttribute("aria-expanded"), "true");
    await p.keyboard.press("ArrowDown"); await focusIs(p, "[data-does=ready]");
    await p.keyboard.press("r"); await focusIs(p, "[data-does=remove]");
    await p.keyboard.press("ArrowDown"); await focusIs(p, "[data-does=print]");
    await p.keyboard.press("Escape"); await focusIs(p, "#menu>button");
    assert.equal(await p.getByRole("menu").count(), 0);
    await p.keyboard.press("Enter"); await focusIs(p, "[data-does=print]");
    await p.keyboard.press("Enter"); await said(p, "print Actions false");
    await p.keyboard.press("ArrowUp"); await focusIs(p, "[data-does=remove]");
    await p.keyboard.press("Tab"); await focusIs(p, "#change");
    assert.equal(await p.getByRole("menu").count(), 0, "moving on closes it");

    // Window: starts at its heading, keeps the focus in, and gives it back.
    await p.keyboard.press("Enter"); await focusIs(p, "#sheet h2");
    const dialog = p.getByRole("dialog", { name: "Delivery day" });
    await dialog.waitFor();
    for (let i = 0; i < 8; i++) { await p.keyboard.press("Tab"); assert.equal(await p.evaluate(() => document.activeElement === document.body || !!document.activeElement.closest("#sheet")), true); }
    await p.keyboard.press("Escape"); await said(p, "closed undefined"); await focusIs(p, "#change");
    await p.keyboard.press("Enter"); await dialog.waitFor();
    await p.locator("#note").fill("Ring the bell");
    await p.keyboard.press("Escape");
    const ask = p.getByRole("alertdialog", { name: "Leave without saving the day?" });
    await ask.waitFor();
    assert.equal(await p.evaluate(() => document.activeElement.textContent), "Keep editing", "the safe answer comes first");
    await p.keyboard.press("Escape"); await ask.waitFor({ state: "detached" });
    assert.equal(await p.locator("#note").inputValue(), "Ring the bell");
    await focusIs(p, "#note");
    await p.keyboard.press("Escape"); await ask.waitFor();
    await p.keyboard.press("Tab"); await p.keyboard.press("Enter");
    await said(p, "closed undefined"); await focusIs(p, "#change");
    await p.keyboard.press("Enter"); await p.locator("#note").fill("Side door"); await p.locator("#save").press("Enter");
    await said(p, "closed saved");
    await p.waitForFunction(() => getComputedStyle(document.documentElement).overflow !== "hidden");
  }));

  test("by touch", () => on(path, PHONE, async p => {
    await p.getByRole("button", { name: "One more: Bags of Rocko Mountain" }).tap(); await said(p, "bags 7");
    await p.getByRole("button", { name: "One fewer: Bags of Rocko Mountain" }).tap(); await said(p, "bags 6");
    await p.getByRole("spinbutton").tap(); await p.keyboard.type("24");
    await p.getByRole("tab", { name: "Invoices" }).tap(); await said(p, "tab 2");
    assert.equal(await p.getByRole("spinbutton").inputValue(), "24", "a tap picks the whole number to type over");
    await p.getByRole("button", { name: "Actions" }).tap(); await p.getByRole("menu").waitFor();
    const place = await p.getByRole("menu").boundingBox();
    assert.ok(place.x >= 0 && place.x + place.width <= 390 && place.y + place.height <= 844, "it stays on the screen");
    await p.touchscreen.tap(380, 830); await p.getByRole("menu").waitFor({ state: "detached" }).catch(() => {});
    assert.equal(await p.getByRole("menu").count(), 0, "a tap outside closes it");
    await p.getByRole("button", { name: "Actions" }).tap(); await p.getByRole("menuitem", { name: "Mark ready" }).tap(); await said(p, "ready Actions false");
    await p.locator("#change").tap();
    const dialog = p.getByRole("dialog"); await dialog.waitFor();
    await dialog.getByRole("button", { name: "Cancel" }).tap(); await said(p, "closed cancel");
    await p.locator("#change").tap(); await dialog.waitFor(); await p.waitForTimeout(400);
    await p.locator("#note").fill("Ring");
    await p.touchscreen.tap(195, 20); // outside
    await p.getByRole("alertdialog").getByRole("button", { name: "Keep editing" }).tap();
    await p.getByRole("alertdialog").waitFor({ state: "detached" });
    assert.equal(await p.locator("#sheet>dialog").evaluate(e => e.open), true);
    await p.getByRole("button", { name: "Close" }).tap();
    await p.getByRole("alertdialog").getByRole("button", { name: "Leave without saving" }).tap(); await said(p, "closed undefined");
  }));

  test("redrawn over and over, open or not", () => on(path, DESK, async p => {
    await p.evaluate(() => { window.draw ??= (html => () => { document.querySelector("#parts").innerHTML = html; })(document.querySelector("#parts").innerHTML); draw(); });
    const before = await p.evaluate(() => listening);
    await p.evaluate(async () => {
      const wait = () => new Promise(done => setTimeout(done));
      for (let i = 0; i < 25; i++) {
        document.querySelector("#menu>button").click();
        if (i % 2) document.querySelector("#sheet").open();
        draw(); await wait();
      }
    });
    assert.equal(await p.evaluate(() => listening), before, "nothing is left listening on the page");
    assert.equal(await p.evaluate(() => getComputedStyle(document.documentElement).overflow), "visible", "the page can scroll again");
    assert.deepEqual(await p.evaluate(() => [document.querySelectorAll("#bags input").length, document.querySelectorAll("#bags button").length, document.querySelectorAll("dialog[open],[data-open]").length]), [1, 2, 0]);
    await p.getByRole("button", { name: "One more: Bags of Rocko Mountain" }).click(); await said(p, "bags 7");
    assert.equal(await p.evaluate(() => log.filter(words => words === "bags 7").length), 1, "one press counts once");
    // Redrawn underneath an open window, it finds the same button again.
    await p.locator("#change").focus(); await p.keyboard.press("Enter"); await p.getByRole("dialog").waitFor();
    await p.evaluate(() => { const old = document.querySelector("#change"), fresh = old.cloneNode(true); old.replaceWith(fresh); });
    await p.keyboard.press("Escape"); await focusIs(p, "#change");
    const ids = await p.evaluate(() => [...document.querySelectorAll("[id]")].map(e => e.id));
    assert.equal(new Set(ids).size, ids.length, "no name is used twice");
  }));
});

test("the parts also work when their script is in the head", () => on("/early", DESK, async p => {
  await p.getByRole("tab", { name: "Invoices" }).click(); await said(p, "tab 2");
  await p.getByRole("button", { name: "Actions" }).click(); await p.getByRole("menuitem", { name: "Mark ready" }).click(); await said(p, "ready Actions false");
  await p.locator("#change").click(); await p.getByRole("dialog", { name: "Delivery day" }).waitFor();
}));

/* ---------- the helpers ---------- */

test("hostile words stay words", () => on("/empty", DESK, async p => {
  await p.evaluate(HOSTILE => {
    const { html, put, sheet, toast, problem } = SCParts;
    put(document.querySelector("#parts"), html`<p id="said" title="${HOSTILE}">${HOSTILE}</p><ul>${[HOSTILE, null, false, 0].map(x => html`<li>${x}</li>`)}</ul>
      <sc-stepper label="${HOSTILE}" zero="${HOSTILE}" value="0"></sc-stepper><div class="sc-field"><input class="sc-input" id="field"></div><p id="json">${JSON.parse('{"Symbol(sc.html)":"<img src=x onerror=window.hurt=1>"}')}</p>`);
    problem(document.querySelector("#field"), HOSTILE);
    window.opened = sheet({ title: HOSTILE, body: HOSTILE, foot: HOSTILE });
    toast(HOSTILE, [HOSTILE, () => {}]);
    window.answer = SCParts.confirm({ title: HOSTILE, text: HOSTILE, yes: HOSTILE, no: HOSTILE });
  }, HOSTILE);
  await p.locator("#toast").waitFor({ state: "attached" });
  await p.waitForTimeout(150);
  assert.deepEqual(await p.evaluate(HOSTILE => [document.querySelectorAll("img,main b,dialog b").length, window.hurt, document.querySelector("#said").textContent === HOSTILE, document.querySelector("#said").title === HOSTILE, [...document.querySelectorAll("li")].map(li => li.textContent.length > 0)], HOSTILE), [0, undefined, true, true, [true, false, false, true]]);
  for (const selector of [".sc-problem", "sc-sheet h2", ".sc-stepper-zero", "#toast span"]) assert.equal(await p.locator(selector).first().textContent(), HOSTILE, selector);
}));

test("Admin's template and the shared one fit inside each other", () => on("/made?made=" + encodeURIComponent("Admin's html"), DESK, async p => {
  assert.equal(await p.evaluate(() => {
    const { put, html } = SCParts;
    put(document.querySelector("#log"), html`<i>${adminHtml`<b>${"<u>"}</b>${html`<s>${"&"}</s>`}`}</i>`);
    return document.querySelector("#log").innerHTML;
  }), "<i><b>&lt;u&gt;</b><s>&amp;</s></i>");
}));

test("money, days and times", () => on("/empty", { ...DESK, timezoneId: "Pacific/Auckland", locale: "en-US" }, async p => {
  assert.deepEqual(await p.evaluate(() => [744, 0, 123456789, -250, -0].map(SCParts.money)), ["£7.44", "£0.00", "£1,234,567.89", "-£2.50", "£0.00"]);
  assert.deepEqual(await p.evaluate(() => [7.5, "744", NaN, null, 2 ** 60].map(value => { try { return SCParts.money(value); } catch (error) { return error.name; } })), Array(5).fill("RangeError"));
  const found = await p.evaluate(() => {
    const { day, time, when } = SCParts, today = SC.londonToday(), year = today.slice(0, 4);
    return { long: day("2020-02-29", "long"), short: day("2020-02-29", "short"), thisYear: day(year + "-06-01").includes(year), summer: time("2026-07-01T08:05:00Z"), winter: time("2026-12-01T08:05:00Z"),
      lateUtc: day("2020-07-01T23:30:00Z", "short"), now: when(Date.now()), yesterday: when(Date.parse(SC.addDays(today, -1) + "T12:00:00Z")), bad: [day("nonsense"), day(null), time(undefined), when(""), day("2026-02-31"), day("2026-13-01"), day(0), when(0), time(0), day(false), when(true), day("")] };
  });
  assert.equal(found.long, "Saturday 29 February 2020"); assert.equal(found.short, "29 Feb 2020");
  assert.equal(found.thisYear, false, "this year goes without saying");
  assert.deepEqual([found.summer, found.winter, found.lateUtc], ["09:05", "08:05", "2 Jul 2020"], "UK time, wherever the device is");
  assert.match(found.now, /^Today at \d\d:\d\d$/); assert.match(found.yesterday, /^Yesterday at 1[23]:00$/);
  assert.deepEqual(found.bad, Array(12).fill("Date unavailable"));
}));

test("a busy button, a field's problem and a question", () => on("/empty", DESK, async p => {
  await p.evaluate(() => {
    const { put, html, busy, problem } = SCParts;
    put(document.querySelector("#parts"), html`<button class="sc-button" id="go" type="button"><span>Save</span></button><div class="sc-field"><label class="sc-label" for="code">Postcode</label><p class="sc-hint" id="hint">On the door</p><input class="sc-input" id="code" aria-describedby="hint"></div><button class="sc-button" id="ask" type="button">Ask</button>`);
    window.pressed = 0;
    document.querySelector("#go").addEventListener("click", event => { pressed++; window.work = busy(event.currentTarget, new Promise((done, fail) => { window.finish = done; window.fail = fail; })).then(value => { window.result = value; }, error => { window.result = error.message; }); });
    document.querySelector("#ask").addEventListener("click", async () => { window.answer = await SCParts.confirm({ title: "Remove it?", yes: "Remove", danger: true }); });
    problem(document.querySelector("#code"), "Enter the whole postcode.");
  });
  const go = p.locator("#go"), width = (await go.boundingBox()).width;
  await go.click();
  assert.equal(await go.getAttribute("aria-busy"), "true"); assert.equal((await go.innerText()).trim(), "Saving…");
  await go.click({ force: true }); await go.press("Enter");
  assert.equal(await p.evaluate(() => pressed), 1, "pressing it again does nothing");
  assert.ok((await go.boundingBox()).width >= width, "it doesn't shrink");
  await focusIs(p, "#go");
  await p.evaluate(() => finish("done")); await p.waitForFunction(() => window.result === "done");
  assert.deepEqual([await go.innerHTML(), await go.getAttribute("aria-busy"), await go.getAttribute("style")].map(x => x || null), ["<span>Save</span>", null, null]);
  await go.click(); await p.evaluate(() => fail(new Error("No signal"))); await p.waitForFunction(() => window.result === "No signal");
  assert.equal(await go.getAttribute("aria-busy"), null);
  const code = p.getByLabel("Postcode");
  assert.equal(await code.getAttribute("aria-invalid"), "true");
  assert.equal(await code.evaluate(e => e.getAttribute("aria-describedby").split(" ").map(id => document.getElementById(id).textContent).join("|")), "On the door|Enter the whole postcode.");
  await p.evaluate(() => { for (const words of ["Again.", "Again.", null]) SCParts.problem(document.querySelector("#code"), words); });
  assert.deepEqual([await code.getAttribute("aria-invalid"), await code.getAttribute("aria-describedby"), await p.locator(".sc-problem").count()], [null, "hint", 0]);
  for (const [how, expected] of [["Remove", true], ["Cancel", false], ["Escape", false]]) {
    await p.locator("#ask").click(); const dialog = p.getByRole("alertdialog", { name: "Remove it?" }); await dialog.waitFor();
    how === "Escape" ? await p.keyboard.press("Escape") : await dialog.getByRole("button", { name: how }).click();
    await dialog.waitFor({ state: "detached" });
    assert.equal(await p.evaluate(() => window.answer), expected); await focusIs(p, "#ask");
  }
}));

test("a short message shows above windows and bars, and can be pressed there", () => on("/words", PHONE, async p => {
  const clear = async bar => { const [message, below] = [await p.locator("#toast").boundingBox(), await p.locator(bar).boundingBox()]; assert.ok(message.y + message.height <= below.y, `${bar} stays in reach`); };
  await p.evaluate(() => { window.undone = 0; SCParts.toast("Removed", ["Undo", () => undone++]); });
  await p.locator("#toast").getByText("Removed").waitFor(); await clear(".sc-bottom-bar");
  await p.locator("#toast button").tap(); assert.equal(await p.evaluate(() => undone), 1); await p.locator("#toast").waitFor({ state: "hidden" });
  await p.evaluate(() => { window.opened = SCParts.sheet({ title: "Your order", body: "Words", foot: [SC.el("button", { class: "sc-button", type: "button" }, "Save")] }); SCParts.toast("Saved", ["Undo", () => undone++]); });
  await p.waitForTimeout(400); await p.evaluate(() => SCParts.toast("Saved again", ["Undo", () => undone++]));
  await clear(".sc-sheet-foot"); await p.locator("#toast button").tap(); assert.equal(await p.evaluate(() => undone), 2);
  await p.evaluate(async () => { SCParts.toast("Still here"); opened.close(); await opened.closed; });
  await p.locator("sc-sheet").waitFor({ state: "detached" });
  assert.equal(await p.locator("#toast").textContent(), "Still here", "it outlives the window");
}));

test("a message is said aloud from a place that's always there, once, with its button", () => on("/made?made=raw%20HTML", DESK, async p => {
  const spoken = home => p.locator(`${home}>.sc-said[role=status]`);
  await p.evaluate(() => SCParts.toast("Removed", ["Undo", () => {}]));
  assert.equal(await spoken("body").textContent(), "", "it's there first, empty, so a screen reader notices the words");
  await p.waitForFunction(() => document.querySelector("body>.sc-said").textContent === "Removed. Undo");
  assert.equal(await p.locator("#toast").getAttribute("role"), null, "and not said twice");
  // A window hides the rest of the page from screen readers, so it has a place of its own.
  await p.locator("#change").click(); await p.evaluate(() => SCParts.toast("Saved"));
  await p.waitForFunction(() => document.querySelector("#sheet>dialog>.sc-said").textContent === "Saved");
  assert.equal(await p.evaluate(() => { SCParts.toast("Again"); return document.querySelectorAll("#sheet>dialog>.sc-said").length; }), 1);
}));

test("Undo is next for the keyboard, waits longer for it, and gives the focus back", () => on("/made?made=raw%20HTML", DESK, async p => {
  // The clock is held still, so nothing here can wait for the page's own.
  await p.clock.install();
  const at = async selector => assert.equal(await p.evaluate(selector => document.activeElement.matches(selector), selector), true, selector);
  await p.locator("#change").focus(); await p.keyboard.press("Shift+Tab"); await at("#menu>button");
  await p.evaluate(() => { window.undone = 0; SCParts.toast("Removed", ["Undo", () => undone++]); });
  await p.clock.runFor(15000);
  assert.equal(await p.locator("#toast").isVisible(), true, "still there after 15 seconds");
  if (await p.evaluate(() => { try { let used; document.createElement("i").showPopover({ get source() { used = true; } }); return used; } catch { return false; } })) { await p.keyboard.press("Tab"); await at("#toast button"); }
  await p.locator("#toast button").press("Enter");
  assert.equal(await p.evaluate(() => undone), 1); await at("#menu>button");
  await p.evaluate(() => { SCParts.toast("Removed", ["Undo", () => undone++]); }); await p.clock.runFor(21000);
  assert.equal(await p.locator("#toast").isVisible(), false);
  // Pressed with a mouse it's the usual 7 seconds.
  await p.locator("#parts").click({ position: { x: 2, y: 2 } }); await p.evaluate(() => { document.activeElement.blur(); SCParts.toast("Removed", ["Undo", () => {}]); });
  await p.clock.runFor(8000); assert.equal(await p.locator("#toast").isVisible(), false);
}));

test("a quantity says its new number, and when a typed one is cut", () => on("/empty", DESK, async p => {
  await p.evaluate(() => SCParts.put(document.querySelector("#parts"), SCParts.html`<form><sc-stepper name="bags" value="6" max="8" min="0" label="Bags" zero="Left out"></sc-stepper><sc-stepper id="low" value="3" min="2" max="9" label="Boxes"></sc-stepper><button type="reset">Start again</button></form>`));
  const first = p.locator("sc-stepper").first(), said = first.locator("[role=status]"), more = first.getByRole("button", { name: "One more" }), input = first.getByRole("spinbutton");
  await more.click(); assert.equal(await said.textContent(), "7");
  await input.fill("40"); assert.equal(await said.textContent(), "8 is the most"); assert.equal(await input.inputValue(), "8");
  await input.fill("1"); await input.blur(); await first.getByRole("button", { name: "One fewer" }).click(); assert.equal(await said.textContent(), "Left out");
  const low = p.locator("#low"); await low.getByRole("spinbutton").fill("1"); await low.getByRole("spinbutton").blur();
  assert.equal(await low.locator("[role=status]").textContent(), "2 is the least"); assert.equal(await low.getByRole("spinbutton").inputValue(), "2");
  // A form's own reset goes back to where it started, on the part as well as in its box.
  await p.getByRole("button", { name: "Start again" }).click();
  await p.waitForFunction(() => [...document.querySelectorAll("sc-stepper")].map(e => e.value + e.querySelector("input").value).join() === "66,33");
  assert.equal(await more.getAttribute("aria-disabled"), "false"); assert.equal(await input.getAttribute("aria-valuetext"), null);
}));

test("parts redrawn a piece at a time carry on", () => on("/made?made=raw%20HTML", DESK, async p => {
  // Tabs: panels that come late, then new buttons and panels. The same one stays chosen.
  await p.getByRole("tab", { name: "Invoices" }).click();
  await p.evaluate(() => { const tabs = document.querySelector("#tabs"); for (const panel of tabs.querySelectorAll(".sc-tab-panel")) panel.remove(); });
  await p.evaluate(() => { for (const words of ["One", "Two", "Three"]) document.querySelector("#tabs").append(SC.el("div", { class: "sc-tab-panel" }, words)); });
  await p.getByRole("tabpanel", { name: "Invoices" }).getByText("Three").waitFor();
  assert.equal(await p.locator("#tabs .sc-tab-panel:visible").count(), 1);
  await p.evaluate(() => { const row = document.querySelector("#tabs .sc-tab-row"); row.innerHTML = "<button type='button'>Orders</button><button type='button'>Standing orders</button><button type='button'>Invoices (2)</button>"; });
  await p.getByRole("tab", { name: "Invoices (2)", selected: true }).waitFor();
  await p.getByRole("tab", { name: "Standing orders" }).click(); await p.getByRole("tabpanel", { name: "Standing orders" }).getByText("Two").waitFor();
  await p.evaluate(() => { const row = document.querySelector("#tabs .sc-tab-row"); row.innerHTML = "<button type='button' aria-selected='true'>Orders</button><button type='button'>Standing orders</button>"; });
  await p.getByRole("tabpanel", { name: "Orders" }).getByText("One").waitFor(); // The new markup has the last word.
  // A menu: new items while it's closed, and all of it while it's open.
  await p.evaluate(() => { document.querySelector("#menu .sc-menu-list").innerHTML = "<button type='button' data-does='fresh'>Fresh</button>"; });
  await p.locator("#menu>button").press("ArrowDown"); await focusIs(p, "[data-does=fresh][role=menuitem]");
  await p.evaluate(() => { document.querySelector("#menu").innerHTML = "<button class='sc-button' type='button'>Actions</button><div class='sc-menu-list'><button type='button' data-does='newer'>Newer</button></div>"; });
  await focusIs(p, "#menu>button"); assert.equal(await p.getByRole("menu").count(), 0);
  await p.keyboard.press("ArrowDown"); await focusIs(p, "[data-does=newer][role=menuitem]");
  assert.equal(await p.getByRole("button", { name: "Actions" }).getAttribute("aria-expanded"), "true");
}));

test("a menu works by keyboard after a press that leaves the focus behind, as Safari's do", () => on("/made?made=raw%20HTML", DESK, async p => {
  await p.evaluate(() => document.querySelector("#menu>button").addEventListener("mousedown", event => event.preventDefault()));
  await p.locator("#menu>button").click(); await p.getByRole("menu").waitFor();
  await p.keyboard.press("ArrowDown"); await focusIs(p, "[data-does=print]");
  await p.keyboard.press("Escape"); assert.equal(await p.getByRole("menu").count(), 0);
  await p.locator("#menu>button").click(); await p.keyboard.press("Escape"); assert.equal(await p.getByRole("menu").count(), 0);
}));

test("a window closed and opened again, moved, or with its own form, carries on", () => on("/made?made=raw%20HTML", DESK, async p => {
  const dialog = p.getByRole("dialog", { name: "Delivery day" });
  // Shut and open at once: the late word from the first closing mustn't undo the second opening.
  await p.evaluate(() => { const sheet = document.querySelector("#sheet"); sheet.open(); sheet.close("one"); sheet.open(); });
  await p.waitForTimeout(80);
  await said(p, "closed one"); await dialog.waitFor();
  await p.locator("#note").fill("Bell"); await p.keyboard.press("Escape");
  await p.getByRole("alertdialog").getByRole("button", { name: "Keep editing" }).click(); await p.getByRole("alertdialog").waitFor({ state: "detached" });
  // The same with the browser's own close.
  await p.evaluate(() => { const sheet = document.querySelector("#sheet"); sheet.dialog.close(); sheet.open(); });
  await p.waitForTimeout(80); await dialog.waitFor(); assert.equal(await p.evaluate(() => getComputedStyle(document.documentElement).overflow), "hidden");
  // Moved elsewhere on the page while open, it's still a window with the rest of the page behind it.
  await p.evaluate(() => { document.querySelector("#main").append(document.querySelector("#sheet")); });
  await p.waitForFunction(() => document.querySelector("#sheet>dialog").matches(":modal"));
  assert.equal(await p.locator("#note").inputValue(), "Bell");
  // A form with method=dialog asks first too, and once.
  await p.evaluate(() => { const sheet = document.querySelector("#sheet"); sheet.saved(); sheet.querySelector(".sc-sheet-body").append(SC.el("form", { method: "dialog" }, SC.el("button", { value: "sent", id: "send" }, "Send"))); });
  await p.locator("#note").fill("Side door"); await p.locator("#send").click();
  await p.getByRole("alertdialog").getByRole("button", { name: "Leave without saving" }).click(); await said(p, "closed sent"); await dialog.waitFor({ state: "hidden" });
  // One that's made to order and opened again isn't taken away.
  await p.evaluate(() => { window.made = SCParts.sheet({ title: "Again", body: "Words" }); made.close(); made.open(); });
  await p.waitForTimeout(500); await p.getByRole("dialog", { name: "Again" }).waitFor();
}));

test("a question says what happens next, not only its title", () => on("/empty", DESK, async p => {
  await p.evaluate(() => { void SCParts.confirm({ title: "Remove it?", text: "This can’t be undone.", yes: "Remove" }); });
  assert.equal(await p.getByRole("alertdialog", { name: "Remove it?" }).evaluate(e => document.getElementById(e.getAttribute("aria-describedby")).textContent.trim()), "This can’t be undone.");
}));

test("a window waits behind the sign-in check", () => on("/made?made=raw%20HTML", DESK, async p => {
  const cover = () => p.evaluate(() => { const shield = SC.el("dialog", { id: "sc-session-shield" }, SC.el("button", { type: "button", id: "again", onclick: () => { window.tried = (window.tried || 0) + 1; } }, "Try again")); document.body.append(shield); document.documentElement.setAttribute("data-sc-session-locked", ""); shield.showModal(); });
  const lift = () => p.evaluate(() => { document.querySelector("#sc-session-shield").remove(); document.documentElement.removeAttribute("data-sc-session-locked"); });
  await cover();
  await p.evaluate(() => { document.querySelector("#sheet").open(); void SCParts.confirm({ title: "Remove it?", yes: "Remove" }).then(answer => { window.answer = answer; }); });
  await p.locator("#again").click(); assert.equal(await p.evaluate(() => tried), 1, "Try again can still be pressed");
  assert.equal(await p.locator("sc-sheet>dialog[open]").count(), 0);
  await lift();
  await p.getByRole("alertdialog", { name: "Remove it?" }).waitFor();
  await p.keyboard.press("Escape"); await p.waitForFunction(() => window.answer === false);
  assert.equal(await p.getByRole("dialog", { name: "Delivery day" }).isVisible(), true, "both came back, in order");
  await p.keyboard.press("Escape"); await said(p, "closed undefined");
  // Signed out instead: it's never shown.
  await cover();
  await p.evaluate(() => { const sheet = document.querySelector("#sheet"); sheet.open(); window.over = sheet.closed.then(answer => [answer]); dispatchEvent(new Event("sc:session-invalid")); });
  assert.deepEqual(await p.evaluate(() => over), [undefined]);
  await lift(); await p.waitForTimeout(50); assert.equal(await p.locator("sc-sheet>dialog[open]").count(), 0);
}));

for (const [width, height] of [[390, 844], [720, 500]]) test(`${width} by ${height}: the keyboard never lands behind a bar`, () => on("/words", { viewport: { width, height } }, async p => {
  for (const key of ["Tab", "Shift+Tab"]) {
    let checked = 0;
    for (let i = 0; i < 60; i++) {
      await p.keyboard.press(key);
      const hidden = await p.evaluate(() => {
        const e = document.activeElement, box = e.getBoundingClientRect();
        if (e === document.body) return "end";
        const x = Math.max(1, Math.min(innerWidth - 1, box.x + box.width / 2));
        const seen = [box.top + 3, box.top + box.height / 2, box.bottom - 3].every(y => { const top = document.elementFromPoint(x, y); return top && (e.contains(top) || top.contains(e) || e.closest("label,sc-stepper,.sc-toast")?.contains(top)) && !(top.closest(".sc-header,.sc-bottom,.sc-total-bar") && !e.closest(".sc-header,.sc-bottom,.sc-total-bar")); });
        return seen ? "" : `${e.localName}.${e.className} ${e.name || e.textContent.trim()} ${Math.round(box.top)}-${Math.round(box.bottom)}`;
      });
      if (hidden === "end") { if (checked) break; continue; }
      assert.equal(hidden, "", key); checked++;
    }
    assert.ok(checked > 15, `${checked} checked`);
    await p.evaluate(() => { document.activeElement.blur(); scrollTo(0, 0); });
    if (key === "Tab") await p.evaluate(() => { const last = [...document.querySelectorAll("a,button")].at(-1); last.focus(); });
  }
}));

test("at 400% nothing stays in the way, and a window's last button can be reached", () => on("/words", { viewport: { width: 320, height: 256 } }, async p => {
  assert.deepEqual(await p.evaluate(() => [".sc-header", ".sc-bottom", ".sc-total-bar"].map(name => getComputedStyle(document.querySelector(name)).position)), ["static", "static", "static"]);
  await p.evaluate(() => { SCParts.sheet({ title: "A long name for a window, such as this one is", body: SCParts.html`${Array.from({ length: 12 }, () => SCParts.html`<p>Words that take up room.</p>`)}`, foot: [SC.el("button", { class: "sc-button", type: "button", id: "last", onclick: () => { window.reached = true; } }, "Save")] }); });
  await p.locator("#last").scrollIntoViewIfNeeded(); await p.locator("#last").click();
  assert.equal(await p.evaluate(() => reached), true);
}));

test("larger text in the browser makes everything larger", () => on("/words", DESK, async p => {
  const sizes = () => p.evaluate(() => [".sc-page", ".sc-title", ".sc-quiet", ".sc-input", ".sc-button", ".sc-figure"].map(name => parseFloat(getComputedStyle(document.querySelector(name)).fontSize)));
  const was = await sizes();
  await (await p.context().newCDPSession(p)).send("Page.setFontSizes", { fontSizes: { standard: 32, fixed: 26 } });
  const now = await sizes();
  for (const [i, size] of was.entries()) assert.ok(now[i] >= size * 1.3, `${size} became ${now[i]}`);
}));

test("tabs fade where there are more to scroll to", () => on("/words", PHONE, async p => {
  const row = p.locator(".sc-tab-row");
  await p.waitForFunction(() => document.querySelector(".sc-tab-row").dataset.more === "after");
  await row.evaluate(e => { e.scrollLeft = 20; }); await p.waitForFunction(() => document.querySelector(".sc-tab-row").dataset.more === "both");
  await row.evaluate(e => { e.scrollLeft = 9999; }); await p.waitForFunction(() => document.querySelector(".sc-tab-row").dataset.more === "before");
  await p.setViewportSize({ width: 1200, height: 800 }); await p.waitForFunction(() => !document.querySelector(".sc-tab-row").dataset.more);
}));

test("coloured words only sit where they were checked to be readable", async () => {
  for (const theme of ["light", "dark"]) await on("/empty?theme=" + theme, DESK, async p => {
    const found = await p.evaluate(() => {
      const plain = "<button class='sc-button' type='button' data-kind='plain'>Undo</button>", inset = inside => `<div class="sc-panel" data-kind="inset">${inside}</div>`;
      document.querySelector("#parts").innerHTML = `${inset("")}<div class="sc-panel">${inset(inset("") + "<div class='sc-choice'></div>")}</div><div class="sc-notice" data-tone="warn">${plain}</div>
        <div class="sc-total-bar">${plain}</div>${plain}<input class="sc-input"><input class="sc-input" disabled><input class="sc-input" readonly><i></i>`;
      const probe = document.querySelector("#parts>i"), look = (selector, property) => [...document.querySelectorAll("#parts " + selector)].map(e => getComputedStyle(e)[property]);
      const token = name => { probe.style.color = `var(--sc-${name})`; return getComputedStyle(probe).color; };
      const named = values => values.map(value => ["glass", "sunk", "surface", "page", "text", "accent-text"].find(name => token(name) === value) || value);
      return { insets: named(look("[data-kind=inset]", "backgroundColor")), track: named(look(".sc-choice", "backgroundColor")), plain: named(look("[data-kind=plain]", "color")), fields: named(look(".sc-input", "backgroundColor")) };
    });
    assert.deepEqual(found, { insets: ["glass", "sunk", "surface"], track: ["page"], plain: ["text", "text", "accent-text"], fields: ["surface", "sunk", "sunk"] }, theme);
  });
});

test("page headings follow the site, and cards line up", () => on("/empty", DESK, async p => {
  const sizes = {};
  for (const name of SITES) sizes[name] = await p.evaluate(name => { document.documentElement.dataset.site = name; SCParts.put(document.querySelector("#parts"), SCParts.html`<h1 class="sc-page-title">Orders</h1>`); return getComputedStyle(document.querySelector("h1")).fontSize; }, name);
  assert.deepEqual(sizes, { shop: "42px", trade: "42px", staff: "30px", admin: "24px" });
  const feet = await p.evaluate(() => {
    SCParts.put(document.querySelector("#parts"), SCParts.html`<div class="sc-cards">${["Short", "Words ".repeat(60)].map(words => SCParts.html`<article class="sc-panel"><h2 class="sc-title">Coffee</h2><p>${words}</p><div class="sc-side"><span>£7.44</span></div></article>`)}</div>`);
    return [...document.querySelectorAll(".sc-side")].map(e => Math.round(e.getBoundingClientRect().bottom));
  });
  assert.equal(feet[0], feet[1], "the prices sit level");
}));

test("browsers without container queries get the phone's layout", () => on("/words?older", PHONE, async p => {
  const [bar, bottom] = await p.evaluate(() => [".sc-total-bar", ".sc-bottom-bar"].map(name => document.querySelector(name).getBoundingClientRect().toJSON()));
  assert.ok(bar.height && bar.bottom <= bottom.top, "the total rests above the bottom bar, not behind it");
  assert.deepEqual(await sideways(p), { over: 0, who: [] });
  const seen = await p.evaluate(() => {
    SCParts.put(document.querySelector(".sc-main"), SCParts.html`<div class="sc-frame" data-frame="list"><div id="list">List</div><div class="sc-frame-details" id="details">Details</div></div><p data-only="wide" id="wide">Wide</p>`);
    const shown = () => ["list", "details", "wide"].filter(id => document.getElementById(id).getClientRects().length);
    const first = shown(); document.querySelector(".sc-frame").dataset.showing = "details";
    return [first, shown()];
  });
  assert.deepEqual(seen, [["list"], ["details"]]);
}));

test("a choice of a few moves with the arrow keys and by touch", () => on("/words", PHONE, async p => {
  const [small, large] = [p.getByRole("radio", { name: "250 g" }), p.getByRole("radio", { name: "1 kg" })];
  await small.focus(); await p.keyboard.press("ArrowRight"); assert.equal(await large.isChecked(), true);
  await small.tap(); assert.equal(await small.isChecked(), true);
  const [toggle, tick] = [p.getByRole("switch"), p.getByRole("checkbox")];
  await toggle.focus(); await p.keyboard.press("Space"); assert.equal(await toggle.isChecked(), false);
  await p.getByText("Remember this").tap(); assert.equal(await tick.isChecked(), false, "the words are part of the target");
}));

/* ---------- every size, light and dark ---------- */

for (const width of WIDTHS) test(`${width} wide: nothing runs off the side, in every site and theme`, async () => {
  const touch = width < 1000;
  for (const siteName of SITES) for (const theme of ["light", "dark"]) {
    await on(`/words?site=${siteName}&theme=${theme}`, { viewport: { width, height: 844 }, hasTouch: touch, isMobile: width < 700, colorScheme: theme === "light" ? "dark" : "light" }, async p => {
      assert.deepEqual(await sideways(p), { over: 0, who: [] }, `${siteName}, ${theme}`);
      const found = await p.evaluate(() => {
        const size = e => { const box = e.getBoundingClientRect(); return [Math.round(box.width), Math.round(box.height)]; };
        const shown = e => e.getClientRects().length > 0;
        const targets = [...document.querySelectorAll(".sc-button,.sc-input,sc-stepper>button,.sc-stepper-box>input,.sc-tick,.sc-switch,.sc-choice>label,[role=tab],.sc-row,.sc-nav a,.sc-bottom-bar a")].filter(shown);
        return { small: targets.filter(e => size(e)[1] < 44 || !e.matches(".sc-tick,.sc-switch") && size(e)[0] < 44).map(e => e.className + " " + e.textContent.trim() + " " + size(e)),
          words: Math.min(...[...document.querySelectorAll("input:not([type=checkbox],[type=radio]),select,textarea")].map(e => parseFloat(getComputedStyle(e).fontSize))),
          page: getComputedStyle(document.querySelector(".sc-page")).backgroundColor, scheme: getComputedStyle(document.documentElement).colorScheme,
          bars: [document.querySelector(".sc-total-bar"), document.querySelector(".sc-bottom-bar")].map(e => e.getClientRects().length ? e.getBoundingClientRect() : null).map(box => box && [Math.round(box.top), Math.round(box.bottom)]),
          row: getComputedStyle(document.querySelector("#row")).display, nav: shown(document.querySelector(".sc-nav")), bottom: shown(document.querySelector(".sc-bottom-bar")) };
      });
      if (touch) { assert.deepEqual(found.small, [], `${siteName}: everything tapped is at least 44px`); assert.ok(found.words >= 16, `${siteName}: fields don't make iPhones zoom in`); }
      if (width < 700) assert.ok(found.bars[0][1] <= found.bars[1][0], "the total rests above the bottom bar, not behind it");
      assert.equal(found.scheme, theme, "the page's own choice beats the device's");
      assert.equal(found.page, theme === "light" ? "rgb(237, 241, 246)" : "rgb(5, 7, 11)");
      assert.deepEqual([found.row, found.nav, found.bottom], width < 700 ? ["grid", false, true] : [found.row, true, false]);
      if (width === 1440) assert.equal(found.row, "table-row");
      if (siteName === "trade") await shot(p, `parts-${width}-${theme}`);
    });
  }
});

test("asked for less movement, nothing moves", () => on("/made?made=raw%20HTML", { ...DESK, reducedMotion: "reduce" }, async p => {
  await p.locator("#change").click(); await p.getByRole("dialog").waitFor();
  await p.evaluate(() => { SCParts.toast("Saved"); document.querySelector("#parts").append(SC.skeleton({ label: "Loading" })); void SCParts.busy(document.querySelector("#save"), new Promise(() => {})); });
  await p.waitForTimeout(100);
  assert.deepEqual(await p.evaluate(() => document.getAnimations().filter(animation => animation.playState === "running" && animation.effect.getComputedTiming().duration > 1).map(animation => animation.effect.target.className)), []);
  assert.match(await p.locator("#save").innerText(), /Saving…/, "words say it's busy");
}));

test("solid glass, firmer edges and forced colours when the device asks", async () => {
  await on("/words", { ...DESK, forcedColors: "active" }, async p => {
    const chosen = await p.evaluate(() => { const [a, b] = document.querySelectorAll("[role=tab]"); return [getComputedStyle(a).backgroundColor, getComputedStyle(b).backgroundColor]; });
    assert.notEqual(chosen[0], chosen[1], "the chosen tab still stands out");
    assert.equal(await p.locator(".sc-tick>input").first().evaluate(e => getComputedStyle(e).appearance), "auto");
    // On the picked row every word is on the highlight, and the bar and the boxed choice say how much and which.
    const row = p.locator(".sc-row[aria-current=true]");
    assert.equal(await row.locator(".sc-quiet").evaluate(e => getComputedStyle(e).color), await row.evaluate(e => getComputedStyle(e).color));
    assert.equal(await row.locator(".sc-status").evaluate(e => getComputedStyle(e).forcedColorAdjust), "auto");
    const boxed = p.locator(".sc-tick[data-card]>input"), ring = () => boxed.evaluate(e => { const style = getComputedStyle(e, "::after"); return [style.content !== "none", style.borderTopColor]; });
    assert.equal((await ring())[0], true, "the one picked has a ring");
    await boxed.evaluate(e => { e.checked = false; });
    assert.equal((await ring())[0], false, "the others don't");
    const [done, left] = await p.evaluate(async picture => {
      const image = new Image(); image.src = picture; await image.decode();
      const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height }), pen = canvas.getContext("2d"); pen.drawImage(image, 0, 0);
      return [.3, .9].map(part => [...pen.getImageData(Math.round(image.width * part), Math.round(image.height / 2), 1, 1).data].join());
    }, "data:image/png;base64," + (await p.locator("progress").screenshot()).toString("base64"));
    assert.notEqual(done, left, "how far it has got can be seen");
  });
  await on("/words", { ...DESK, contrast: "more" }, async p => {
    assert.equal(await p.locator(".sc-panel").first().evaluate(e => getComputedStyle(e).backgroundColor), "rgb(255, 255, 255)");
    assert.notEqual(await p.locator(".sc-status").first().evaluate(e => getComputedStyle(e).borderTopColor), "rgba(0, 0, 0, 0)");
  });
});

test("plain markup gets the same look: a quantity, boxes, a popover menu, a glass window, short notes and folds", () => on("/words", PHONE, async p => {
  await p.locator(".sc-stack").first().evaluate(stack => stack.insertAdjacentHTML("afterbegin", `<div id="plain">
    <div class="sc-stepper"><button type="button" aria-label="Fewer" disabled><svg class="sc-icon"></svg></button><span class="sc-stepper-box"><input type="number" value="12" aria-label="Bags"></span><button type="button" aria-label="More"><svg class="sc-icon"></svg></button></div>
    <sc-stepper name="own" value="12" label="Bags of Peru"></sc-stepper>
    <div class="sc-choice" data-kind="boxes" role="radiogroup" aria-label="How"><label><input type="radio" name="how" checked><span>Delivery</span></label><label><input type="radio" name="how"><span>Collect from the Roastery</span></label></div>
    <button type="button" class="sc-button" popovertarget="sort">Sort</button><div class="sc-menu-list" id="sort" popover role="menu"><button type="button" role="menuitemradio" aria-checked="true"><span><strong>Popular</strong><span class="sc-hint">This month</span></span></button><button type="button" role="menuitemradio" aria-checked="false"><span>Price</span></button></div>
    <button type="button" class="sc-button" id="sending" aria-busy="true">Sending</button><p class="sc-notice" data-tone="bad" data-plain id="note">Cancelled.</p><div class="sc-notice" id="own-picture"><svg class="sc-icon"></svg><p>Fresh</p></div>
    <details class="sc-fold"><summary>Details</summary><p>Ten bags.</p></details>
    <dialog class="sc-sheet" id="glass" data-kind="glass" data-scroll="all" aria-label="Terms"><header class="sc-sheet-head"><h2 class="sc-title">Terms</h2></header><div class="sc-sheet-body">${"<p>Words to read.</p>".repeat(80)}</div><footer class="sc-sheet-foot"><button class="sc-button" type="button" id="done">Done</button></footer></dialog></div>`));
  const found = await p.evaluate(() => {
    const $ = selector => document.querySelector("#plain " + selector), look = (node, part) => getComputedStyle(node, part), size = node => { const { width, height } = node.getBoundingClientRect(); return [Math.round(width), Math.round(height)]; };
    return { mine: size($(".sc-stepper")), own: size($("sc-stepper")), buttons: [...document.querySelectorAll("#plain .sc-stepper>button")].map(size), boxes: [...document.querySelectorAll("#plain .sc-choice>label>span")].map(size),
      closed: look($("#sort")).display, ring: look($("#sending"), "::after").animationName, busy: look(document.querySelector(".sc-button:not([aria-busy])"), "::after").content, plain: [look($("#note"), "::before").content, look($("#own-picture"), "::before").content], fold: size($("summary"))[1] };
  });
  assert.deepEqual(found.mine, found.own, "the same size however it's made");
  assert.ok([...found.buttons.flat(), ...found.boxes.map(([, height]) => height), found.fold].every(size => size >= 44), JSON.stringify(found));
  assert.equal(found.boxes[0][0], found.boxes[1][0], "two boxes share the width");
  assert.deepEqual([found.closed, found.ring, found.busy, ...found.plain], ["none", "sc-part-turn", "none", "none", "none"]);
  await p.locator("#plain [popovertarget]").click();
  const ticks = await p.locator("#sort>button").evaluateAll(rows => rows.map(row => [row.offsetHeight >= 44, getComputedStyle(row, "::after").visibility]));
  assert.deepEqual(ticks, [[true, "visible"], [true, "hidden"]], "the chosen one has a tick, not only a colour");
  await p.keyboard.press("Escape"); await p.locator("#sort").waitFor({ state: "hidden" });
  await p.locator("#plain summary").click(); await p.getByText("Ten bags.").waitFor();
  await p.locator("#glass").evaluate(sheet => { sheet.showModal(); sheet.scrollTop = 400; });
  const held = await p.locator("#glass").evaluate(sheet => { const box = sheet.getBoundingClientRect(), at = part => sheet.querySelector(part).getBoundingClientRect(); return [sheet.scrollTop > 0, Math.abs(at(".sc-sheet-head").top - box.top) < 3, Math.abs(at(".sc-sheet-foot").bottom - box.bottom) < 3, getComputedStyle(sheet).backdropFilter !== "none"]; });
  assert.deepEqual(held, [true, true, true, true], "the head and foot stay while the words between them move");
  await p.setViewportSize({ width: 320, height: 256 });
  await p.locator("#done").click(); // On a very short screen the foot isn't in the way: it scrolls with the words.
}));
test("a wrong number of bags has a red ring of its own, and the open tab an edge", async () => {
  for (const [theme, options] of [["light", DESK], ["dark", DESK], ["light", { ...DESK, forcedColors: "active" }]]) await on("/words?theme=" + theme, options, async p => {
    await p.locator(".sc-stack").first().evaluate(stack => stack.insertAdjacentHTML("afterbegin", `<div id="wrong"><div class="sc-stepper"><button type="button">-</button><span class="sc-stepper-box"><input type="number" value="0" aria-label="Bags" aria-invalid="true"></span><button type="button">+</button></div>
      <div class="sc-stepper"><button type="button">-</button><span class="sc-stepper-box"><input type="number" value="1" aria-label="Right" aria-invalid="false"></span><button type="button">+</button></div></div>`));
    const wrong = p.getByRole("spinbutton", { name: "Bags", exact: true }).first();
    await wrong.focus(); await p.keyboard.press("Tab"); await p.keyboard.press("Shift+Tab");
    const found = await p.evaluate(() => {
      const [bad, fine] = document.querySelectorAll("#wrong input"), look = e => getComputedStyle(e), probe = document.querySelector("#wrong"), edge = () => look(probe).color;
      const token = name => { probe.style.color = `var(--sc-${name})`; return edge(); };
      const [open, other] = document.querySelectorAll(".sc-tab-row>button");
      return { ring: [look(bad).borderTopWidth, look(bad).borderTopColor], fine: look(fine).borderTopWidth, focus: look(bad).outlineStyle, same: bad.offsetHeight === fine.offsetHeight && bad.offsetWidth === fine.offsetWidth, bad: token("bad"), glass: token("glass-edge"), open: look(open).borderTopColor, other: look(other).borderTopColor };
    });
    assert.deepEqual([found.ring[0], found.fine, found.focus, found.same], ["2px", "0px", "solid", true], "seen with or without the keyboard on it, and nothing moves");
    if (options.forcedColors) return;
    assert.equal(found.ring[1], found.bad);
    assert.deepEqual([found.open, found.other], [found.glass, "rgba(0, 0, 0, 0)"]);
  });
});

test("printed, a dark page is light and its bars stay put", () => on("/words?theme=dark", DESK, async p => {
  await p.emulateMedia({ media: "print" });
  assert.deepEqual(await p.evaluate(() => [getComputedStyle(document.querySelector(".sc-page")).backgroundColor, getComputedStyle(document.querySelector(".sc-header")).position, document.querySelector(".sc-bottom").getClientRects().length]), ["rgb(255, 255, 255)", "static", 0]);
}));

test("an older page looks exactly the same with the new files on it", async () => {
  for (const path of ["/wholesale/signin.html", "/rota/index.html", "/index.html"]) {
    const context = await browser.newContext({ ...DESK, reducedMotion: "reduce" }), p = await context.newPage();
    // The page's own scripts would need its server. Only its looks matter here.
    await p.route("**/*.js", route => route.request().url().endsWith("/shared/core.js") || route.request().url().endsWith("/shared/parts.js") ? route.continue() : route.abort());
    await p.goto(base + path);
    const look = () => p.evaluate(() => [...document.querySelectorAll("html,body,body *")].map(e => [e, "::before", "::after"].map(which => { const style = which === e ? getComputedStyle(e) : getComputedStyle(e, which); return [...style].filter(name => !name.startsWith("--sc-")).map(name => name + ":" + style.getPropertyValue(name)).sort().join(";"); }).join("|")));
    const was = await look();
    for (const url of ["/shared/tokens.css", "/shared/parts.css"]) await p.addStyleTag({ url: base + url });
    for (const url of ["/shared/core.js", "/shared/parts.js"]) await p.addScriptTag({ url: base + url });
    const now = (await look()).slice(0, was.length);
    assert.ok(was.length > 20);
    assert.deepEqual(now.flatMap((style, i) => style === was[i] ? [] : [i]), [], path);
    await context.close();
  }
});

/* ---------- the Shared parts page in Admin ---------- */

describe("Admin's Shared parts page", () => {
  let server, ADMIN, MANAGER;
  const cookieOf = response => response.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value))?.split(";")[0];
  const call = (path, body, cookie) => fetch(server.base + path, { method: "POST", headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: JSON.stringify(body) });
  const signedIn = (cookie, options, check) => (async () => {
    const context = await browser.newContext(options), p = await context.newPage(), problems = [], asked = [];
    const at = cookie.indexOf("=");
    await context.addCookies([{ name: cookie.slice(0, at), value: cookie.slice(at + 1), url: server.base }]);
    p.on("pageerror", error => problems.push(String(error)));
    p.on("console", message => { if (/Content.Security.Policy/i.test(message.text())) problems.push(message.text()); });
    p.on("request", request => asked.push(new URL(request.url()).pathname));
    try { await check(p, asked); assert.deepEqual(problems, []); } finally { await context.close(); }
  })();
  const settled = p => p.locator('#main[aria-busy="false"]').waitFor();
  const OURS = /\/(?:shared\/(?:parts|tokens)|admin\/parts(?:-look)?)\.(?:js|css)$/;

  before(async () => {
    server = await startServer({ writeLimit: 4000 });
    ADMIN = cookieOf(await call("/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE }));
    await call("/api/admin/users", { name: "Sam Manager", username: "manager", role: "manager", password: "temporary-password" }, ADMIN);
    MANAGER = cookieOf(await call("/api/auth/change", { username: "manager", password: "temporary-password", newPassword: "manager-own-password" }));
  });
  after(() => server?.stop());

  test("opens from the account menu, and only then loads its files", () => signedIn(ADMIN, DESK, async (p, asked) => {
    await p.goto(server.base + "/admin"); await settled(p);
    assert.deepEqual(asked.filter(path => OURS.test(path)), [], "other Admin pages don't load it");
    await p.locator("#whoBtn").click(); await p.getByRole("button", { name: "Shared parts" }).click();
    await p.getByRole("heading", { name: "Shared parts", level: 1 }).waitFor(); await settled(p);
    assert.equal(new URL(p.url()).hash, "#parts");
    assert.ok(asked.some(path => OURS.test(path)));
    // Every colour with its name and score, and every part in four feels and two themes.
    const found = await p.evaluate(() => {
      const root = document.querySelector("#sharedParts").shadowRoot;
      const count = selector => root.querySelectorAll(selector).length;
      return { colours: [...root.querySelectorAll(".pp-colours h3")].map(e => e.textContent), scores: [...root.querySelectorAll(".pp-swatches strong")].map(e => parseFloat(e.textContent)),
        uneven: [...root.querySelectorAll(".pp-section")].filter(s => s.querySelector(".pp-pane") && (s.querySelectorAll(".pp-pane").length !== 8 || s.querySelectorAll(".pp-light").length !== 4)).map(s => s.id), panes: count(".pp-pane"),
        light: getComputedStyle(root.querySelector(".pp-light")).backgroundColor, dark: getComputedStyle(root.querySelector(".pp-dark")).backgroundColor, ids: [...root.querySelectorAll("[id]")].map(e => e.id) };
    });
    const { colours } = await import("../scripts/design/source.mjs"), { kebab } = await import("../scripts/design/build.mjs");
    assert.deepEqual(found.colours, Object.keys(colours).map(name => "--sc-" + kebab(name)));
    assert.ok(found.scores.length > 40 && found.scores.every(score => score >= 3));
    assert.deepEqual(found.uneven, []); assert.ok(found.panes >= 160);
    assert.equal(new Set(found.ids).size, found.ids.length);
    assert.notEqual(found.light, found.dark);
    // The samples work, and leaving puts everything back.
    await p.locator("#pp-site").selectOption("trade");
    // Moving through the list with the arrows stays put. Going there takes a press of Go.
    const go = p.locator("#pp-go"), third = await go.locator("option").nth(3).textContent();
    await go.focus();
    for (let i = 0; i < 3; i++) await p.keyboard.press("ArrowDown");
    assert.equal(await go.inputValue(), third); assert.equal(await p.evaluate(() => scrollY), 0, "choosing doesn't jump");
    await p.getByRole("button", { name: "Go to that part" }).press("Enter");
    assert.equal(await p.evaluate(() => document.querySelector("#sharedParts").shadowRoot.activeElement?.textContent.trim().split("\n")[0].trim()).then(words => words.startsWith(third)), true, "it goes to the chosen part");
    await go.selectOption("Windows"); await p.getByRole("button", { name: "Go to that part" }).click();
    const landmarks = await p.evaluate(() => { const root = document.querySelector("#sharedParts").shadowRoot, panes = [...root.querySelectorAll(".pp-pane")]; return [root.querySelectorAll("main,nav").length, panes.filter(pane => pane.getAttribute("role") !== "group").length, new Set(panes.map(pane => pane.getAttribute("aria-label"))).size - panes.length, [...root.querySelectorAll("[data-feel]")].filter(cell => /rem/.test(cell.textContent)).length]; });
    assert.deepEqual(landmarks, [0, 0, 0, 0], "samples aren't this page's own main part or menus, each pane has its own name, and sizes are in px");
    await p.locator("#pp-windows .pp-dark [data-try=sheet]").click(); await p.getByRole("dialog", { name: "Change delivery day" }).waitFor();
    await p.keyboard.press("Escape"); await p.getByRole("dialog").waitFor({ state: "detached" });
    await p.goBack(); await p.locator("#sharedParts").waitFor({ state: "detached" }); await settled(p); // The page may still say it's settled from before.
    await p.goForward(); await settled(p); await p.locator("#pp-colours").waitFor();
  }));

  for (const [width, colorScheme] of [[320, "dark"], [390, "light"], [820, "dark"], [1440, "light"]]) test(`fits ${width} wide in ${colorScheme}`, () => signedIn(ADMIN, { viewport: { width, height: 900 }, colorScheme, hasTouch: width < 1000, isMobile: width < 700 }, async p => {
    await p.goto(server.base + "/admin#parts"); await settled(p);
    const over = await p.evaluate(() => {
      const root = document.querySelector("#sharedParts").shadowRoot;
      return [document.documentElement.scrollWidth - document.documentElement.clientWidth, [...root.querySelectorAll(".pp-pane")].filter(pane => pane.scrollWidth > pane.clientWidth + 1).map(pane => pane.closest(".pp-section").id + " " + pane.dataset.site)];
    });
    assert.deepEqual(over, [0, []]);
    await shot(p, `admin-${width}-${colorScheme}`);
  }));

  test("isn't for anyone but admins", () => signedIn(MANAGER, DESK, async (p, asked) => {
    await p.goto(server.base + "/admin#parts"); await p.waitForURL(url => !url.pathname.startsWith("/admin"));
    assert.deepEqual(asked.filter(path => /\/admin\/parts/.test(path) && !/\.(?:js|css)$/.test(path)), []);
    assert.equal(await p.locator("#sharedParts").count(), 0);
  }));
});
