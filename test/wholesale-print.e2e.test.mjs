import { selectWholesaleSection, openWholesaleSetting } from "./admin-workspace-helpers.mjs";
// Admin → Wholesale → Orders: Print new orders, Select to print and Bags to process, on a phone and an iPad.
// window.print is stubbed; the printed pages are what's in #wPrintArea. Needs Playwright with Chromium.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }
let srv, b, ADMIN, A;
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
before(async () => {
  srv = await startServer({ writeLimit: 2000 });
  b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const credentials = { username: "print.buyer", password: "print-buyer-password" };
  await call("POST", "/api/wholesale/auth/register", { address: "1 Test Street, Norwich", postcode: "NR1 1AA", ...credentials, business: "Print Café", contact: "Buyer", email: "print@example.com" }, null);
  const account = (await call("GET", "/api/admin/wholesale")).body.accounts.find((row) => row.username === credentials.username);
  await call("PUT", `/api/admin/wholesale/customers/${account.customerId}/account`, { username: credentials.username, ifVersion: account.version, active: true, approvalStatus: "approved" });
  A = (await call("POST", "/api/wholesale/auth/login", credentials, null)).cookie;
  const customer = (await call("GET", "/api/wholesale/session", undefined, A)).body.customer;
  const updated = await call("PUT", `/api/admin/wholesale/customers/${customer.id}`, {
    business: customer.business, email: customer.email, contact: customer.contact, note: "", ifVersion: customer.version, status: "Active", address: "10 Bike Lane", postcode: "NR1 1AA", localBikeDelivery: true,
  });
  assert.equal(updated.status, 200, updated.text);
  for (const lines of [[{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 6, price: 1800 }, { productId: "campo", pack: "quarter", grind: "filter", quantity: 12, price: 500 }], [{ productId: "house", pack: "quarter", grind: "espresso", quantity: 8, price: 500 }]]) {
    const session = (await call("GET", "/api/wholesale/session", undefined, A)).body;
    assert.equal((await call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), lines, delivery: lines.length === 1 ? "Delivery" : "Roastery collection", locationId: "primary", reference: "", customerNote: "Own labels" , customerVersion: session.customer.version }, A)).status, 201);
  }
});
after(async () => { await b?.close(); await srv?.stop(); });

for (const [screen, viewport] of [["small phone", { width: 320, height: 844 }], ["phone", { width: 390, height: 852 }], ["compact tablet", { width: 701, height: 1024 }], ["tablet", { width: 820, height: 1180 }], ["split desktop", { width: 1340, height: 900 }], ["desktop", { width: 1440, height: 900 }], ["wide toolbar", { width: 1560, height: 1000 }], ["wide desktop", { width: 1920, height: 1080 }]]) for (const colorScheme of ["light", "dark"]) {
  test(`wholesale order controls stay inside the panel on ${screen} ${colorScheme}`, async () => {
    const ctx = await b.newContext({ viewport, colorScheme, isMobile: viewport.width < 600, hasTouch: viewport.width < 1024, reducedMotion: "reduce" });
    const [name, value] = ADMIN.split("="); await ctx.addCookies([{ name, value, url: srv.base }]);
    const p = await ctx.newPage(), errors = []; p.on("pageerror", e => errors.push(e.message));
    try {
      await p.goto(srv.base + "/admin#wholesale"); await p.locator('[data-act="wh-order"]').first().waitFor();
      if (screen === "split desktop") {
        // Exercise wider system font metrics at the first split-layout width.
        await p.addStyleTag({ content: ':root { --body:"DejaVu Sans",system-ui; --display:"DejaVu Sans",system-ui; }' });
      }
      const panel = p.locator('.w-list-panel[aria-labelledby="wOrdersTitle"]');
      const geometry = await panel.evaluate(node => {
        const bounds = node.getBoundingClientRect();
        const elements = [...node.querySelectorAll('.w-list-header .btn,.search,.w-print-menu summary,[data-act="wh-totals"],.w-order,.w-order .end,[data-act="wh-next"]')];
        return { overflow: node.scrollWidth - node.clientWidth, outside: elements.filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.left < bounds.left - 1 || r.right > bounds.right + 1); }).map(e => e.className + ': ' + e.textContent.trim()) };
      });
      assert.ok(geometry.overflow <= 1, `the panel must not clip its contents: ${JSON.stringify(geometry)}`);
      assert.deepEqual(geometry.outside, [], 'actions, prices and order rows fit inside the panel');
      const trigger = panel.getByRole("link", {name:"Wholesale settings",exact:true});
      const header = panel.locator(".w-list-header");
      if (viewport.width <= 390) {
        const selector = p.getByRole("button", { name: "Wholesale section: Orders & dispatch", exact: true });
        await selector.waitFor();
        const sectionFits = await selector.evaluate(node => {
          const text = node.querySelector(".w-section-value"), arrow = node.querySelector("svg:last-child");
          const range = new Range(); range.selectNodeContents(text);
          const lines = [...range.getClientRects()];
          return lines.length === 1 && lines[0].left >= node.getBoundingClientRect().left && lines[0].right <= arrow.getBoundingClientRect().left;
        });
        assert.ok(sectionFits, "the full Wholesale section name fits on one line before the arrow");
        assert.equal(await p.getByRole("heading", { name: "Orders & dispatch", exact: true }).count(), 1);
        const controls = await p.locator(".w-operations").evaluate(node => {
          const [, labelButton] = node.querySelectorAll(".fulfil-tools > button");
          const firstTool = labelButton.previousElementSibling.getBoundingClientRect();
          const secondTool = labelButton.getBoundingClientRect();
          const handover = node.querySelector(".fulfil-handover").getBoundingClientRect();
          const status = node.querySelector("#wOrderStatus").getBoundingClientRect();
          const print = node.querySelector(".w-print-bar").getBoundingClientRect();
          const panel = node.querySelector(".w-orders-panel").getBoundingClientRect();
          const totals = node.querySelector('.w-print-bar [data-act="wh-totals"]');
          const range = new Range(); range.selectNodeContents(totals);
          return {
            toolsAlign: firstTool.left === handover.left && secondTool.right === handover.right &&
              firstTool.width === secondTool.width && secondTool.left - firstTool.right === 8,
            printGap: print.top - status.bottom,
            printInset: print.left - panel.left - 1,
            totalsLines: range.getClientRects().length,
          };
        });
        assert.deepEqual(controls, {toolsAlign:true, printGap:8, printInset:16, totalsLines:1});
        const headerFits = await header.evaluate(node => {
          const title = node.querySelector("h2"), actions = node.querySelector(".w-header-actions");
          const range = new Range(); range.selectNodeContents(title);
          const lines = [...range.getClientRects()];
          const heading = node.querySelector(".w-queue-heading").getBoundingClientRect();
          const row = actions.getBoundingClientRect();
          const buttons = [...actions.querySelectorAll(".btn")].filter(el => el.getClientRects().length).map(el => el.getBoundingClientRect());
          return lines.length === 1 && heading.bottom <= row.top && buttons.length === 2
            && Math.abs(buttons[0].width - buttons[1].width) < 1 && Math.abs(buttons[0].top - buttons[1].top) < 1;
        });
        assert.ok(headerFits, "the queue title and count stay above an aligned row of equal-width actions");
        await header.getByRole("button", { name: "View orders", exact:true }).click();
        assert.ok(await panel.locator("[data-order-entry] > .w-order").first().evaluate(node => node === document.activeElement),
          "the shortcut moves keyboard focus straight to the first result");
        await p.evaluate(() => window.scrollTo({top:0, behavior:"instant"}));
        if (viewport.width === 320) {
          const printFits = await p.locator(".w-print-menu > summary").evaluate(node => {
            const arrow = node.querySelector("span:last-child").getBoundingClientRect();
            const text = [...node.childNodes].find(child => child.nodeType === Node.TEXT_NODE && child.textContent.trim() === "Print");
            const range = new Range(); range.selectNodeContents(text);
            const label = range.getBoundingClientRect(), bounds = node.getBoundingClientRect();
            return getComputedStyle(node.querySelector("svg")).display === "none"
              && label.left >= bounds.left + 7 && label.right < arrow.left && arrow.width > 0 && arrow.right <= bounds.right - 7;
          });
          assert.ok(printFits, "the Print label and menu arrow have clear space inside the narrow button");
        }
      }
      await trigger.scrollIntoViewIfNeeded();
      const layout = () => panel.evaluate(node => {
        const header = node.querySelector('.w-list-header');
        const order = node.querySelector('.w-order').getBoundingClientRect();
        // Layout dimensions avoid fractional roundoff from the scrolled viewport.
        return { height: header.offsetHeight, width: header.offsetWidth, toFirstOrder: Math.round(order.top - header.getBoundingClientRect().top) };
      });
      const before = await layout();
      if (viewport.width >= 1340) {
        const slots = await header.evaluate(node => [...node.querySelectorAll("h2, .w-result-count, .w-header-actions > button, .w-new-order, .w-order-settings")]
          .map(el => { const box = el.getBoundingClientRect(); return { text: el.textContent.trim(), center: box.top + box.height / 2, left: box.left, right: box.right }; }));
        const centres = slots.map(slot => slot.center);
        assert.ok(Math.max(...centres) - Math.min(...centres) < 12, `the title, count and actions share one row: ${JSON.stringify(slots)}`);
        for (const [i, slot] of slots.entries()) {
          assert.ok(slot.right > slot.left && (!i || slot.left >= slots[i - 1].right - 1), `${slot.text} has room beside the preceding control`);
        }
      }
      assert.equal(await panel.locator(".w-order-settings-actions").count(), 0, "the queue has a single shortcut to Admin Settings");
      const hitTarget = await trigger.evaluate(node => {
        const box = node.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return box.width >= 44 && box.height >= 44 && node.contains(hit);
      });
      assert.ok(hitTarget, "the settings shortcut is visible and easy to tap");
      await trigger.focus();
      await p.keyboard.press("Enter");
      const search = p.getByRole("searchbox", {name:"Search settings"});
      await search.waitFor();
      assert.equal(await search.inputValue(), "Wholesale");
      for (const [topic, action, form] of [["announcement","wh-announcement","#wAnnForm"], ["order-alerts","wh-order-emails","#wOrderEmailsForm"]]) {
        await p.locator(`.as-index [data-setting="${topic}"]`).click();
        const edit = p.locator(`.as-content [data-act="${action}"]`);
        await edit.click();
        await p.locator(form).waitFor();
        assert.ok(await p.locator("#sheet").evaluate(node => node.scrollWidth <= node.clientWidth + 1), `${action} fits the window width`);
        await p.locator('#sheet [data-sheet="close"]').first().click();
        await p.locator("#scrim").waitFor({state:"hidden"});
        assert.equal(await edit.evaluate(node => node === document.activeElement), true, "closing the editor returns focus to its setting");
        await p.goBack();
        await search.waitFor();
        assert.equal(await search.inputValue(), "Wholesale");
      }
      await p.goBack();
      await trigger.waitFor();
      assert.deepEqual(await layout(), before, "returning to Orders preserves the queue layout");
      const toolbar = p.locator(viewport.width < 1340 ? ".w-orders-panel .w-order-toolbar" : ".w-order-controls");
      assert.ok(await toolbar.evaluate(node => node.scrollWidth <= node.clientWidth + 1), "the filter toolbar fits");
      const status = p.getByRole("combobox", { name:"Order status", exact:true });
      assert.equal(await status.locator('option[value="New"]').textContent(), "New · 2");
      await status.selectOption("Cancelled");
      await p.getByRole("heading", { name:"No matching orders" }).waitFor();
      await p.waitForFunction(() => document.activeElement.id === "wOrderStatus");
      assert.equal(await panel.getByRole("button", { name:"Clear filters", exact:true }).count(), 1);
      assert.match(await panel.locator(".w-active-filters").textContent(), /Cancelled/);
      await status.selectOption("all");
      await p.locator('[data-act="wh-order"]').first().waitFor();
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
      if (process.env.WHOLESALE_SCREENSHOT_DIR) { await panel.evaluate(node => node.scrollIntoView({ block: 'start' })); await p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/orders-${screen}-${colorScheme}.png` }); }
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  });
}

test("Orders shows live totals and opens the packing and filtering tools from a phone", async () => {
  const ctx = await b.newContext({ viewport: {width:390,height:844}, isMobile:true, hasTouch:true, reducedMotion:"reduce" });
  try {
    const [name, value] = ADMIN.split("=");
    await ctx.addCookies([{ name, value, url:srv.base }]);
    const page = await ctx.newPage();
    await page.goto(srv.base + "/admin#wholesale/orders/all");
    const tabs = page.getByRole("navigation", {name:"Order views"});
    await tabs.waitFor();
    assert.deepEqual(await tabs.getByRole("link").allTextContents(), ["Fulfilment","Online","Tracking","History"]);
    assert.deepEqual(await page.locator(".w-order-metrics strong").allTextContents(), ["2","0","0"]);
    assert.equal(await page.locator(".w-orders-actions a").getAttribute("href"), "#wholesale/orders/new");
    await page.getByRole("button", {name:"Packing list", exact:true}).click();
    await page.locator('.w-print-options [data-act="wh-print-new"]').waitFor();
    await page.locator(".w-print-menu summary").click();
    await page.getByRole("button", {name:"Filters", exact:true}).click();
    await page.locator("#wq:focus").waitFor();
    await tabs.getByRole("link", {name:"History"}).click();
    await tabs.locator('[aria-current="page"]', {hasText:"History"}).waitFor();
    assert.match(page.url(), /#wholesale\/orders\/history$/);
  } finally { await ctx.close(); }
});

test("Orders lets a keyboard user move from search through the queue without changing the selection", async () => {
  for (const width of [390,1440]) {
    const ctx = await b.newContext({ viewport:{width,height:900}, colorScheme:width===390?"dark":"light", reducedMotion:"reduce" });
    try {
      const [name,value] = ADMIN.split("=");
      await ctx.addCookies([{ name,value,url:srv.base }]);
      const page = await ctx.newPage();
      await page.goto(srv.base + "/admin#wholesale/orders/all");
      const rows = page.locator(".w-order");
      await rows.first().waitFor();
      await page.evaluate(() => document.fonts.ready);
      if (process.env.ORDER_HUB_SHOTS) await page.screenshot({path:`${process.env.ORDER_HUB_SHOTS}/orders-${width===390?"phone":"desktop"}.png`});
      await page.getByRole("searchbox",{name:"Search wholesale orders"}).press("ArrowDown");
      for (const [key,index] of [["",0],["ArrowDown",1],["ArrowUp",0],["End",1],["Home",0]]) {
        if (key) await page.keyboard.press(key);
        assert.ok(await rows.nth(index).evaluate(node => node === document.activeElement), `Focus landed on row ${index+1} after ${key}`);
        if (width === 1440) assert.equal(await rows.first().getAttribute("aria-pressed"),"true");
        assert.equal(await page.locator("#scrim:visible").count(),0);
      }
      await page.keyboard.press("Enter");
      if (width === 390) await page.locator("#scrim:visible").waitFor();
      else await page.locator("#wOrderPreview .w-preview-panel").waitFor();
    } finally { await ctx.close(); }
  }
});

test("print new orders, pick orders to print, and see the bags to process", async () => {
  for (const [name, viewport, isMobile] of [["phone", { width: 390, height: 844 }, true], ["iPad", { width: 1180, height: 820 }, false]]) {
    const ctx = await b.newContext({ viewport, isMobile, hasTouch: isMobile });
    const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    await ctx.addInitScript(() => { window.print = () => { window.__printed = document.getElementById("wPrintArea")?.innerText || ""; }; });
    const p = await ctx.newPage(); const errors = []; p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(srv.base + "/admin#wholesale");
    await selectWholesaleSection(p, "orders"); await p.locator('[data-act="wh-order"]').first().waitFor();

    // Order alerts: the customer confirmation switch saves and comes back as saved.
    await openWholesaleSetting(p, "order-alerts", "wh-order-emails"); await p.locator("#wConfirmCustomers").waitFor();
    assert.equal(await p.locator("#wConfirmCustomers").isChecked(), true, "customer confirmations are on by default");
    await p.locator("#wConfirmCustomers").uncheck(); await p.locator('#sheet [data-sheet="save"]').click(); await p.locator("#wConfirmCustomers").waitFor({ state: "detached" });
    await selectWholesaleSection(p, "orders");
    await openWholesaleSetting(p, "order-alerts", "wh-order-emails"); await p.locator("#wConfirmCustomers").waitFor();
    assert.equal(await p.locator("#wConfirmCustomers").isChecked(), false);
    await p.locator("#wConfirmCustomers").check();
    if (process.env.WHOLESALE_SCREENSHOT_DIR) { await p.locator("#wConfirmCustomers").scrollIntoViewIfNeeded(); await p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/order-alerts-${name}.png` }); }
    await p.locator('#sheet [data-sheet="save"]').click(); await p.locator("#wConfirmCustomers").waitFor({ state: "detached" });
    await selectWholesaleSection(p, "orders");

    await p.locator('[data-act="wh-totals"]').click(); await p.locator(".wp-tiles").waitFor();
    assert.match((await p.locator(".wp-tiles").innerText()).replace(/\s+/g, " "), /250 g bags 20 1 kg bags 6 All bags 26 11 kg of coffee/, name);
    assert.match(await p.locator(".wp-body").innerText(), /To pack: by coffee, size and grind/);
    await p.locator('[data-sheet="close"]').first().click();
    // Let the sheet finish closing first.
    await p.locator(".wp-body").waitFor({ state: "detached" });
    // The page redraws once the settings saved above come back from the server, which closes the print menu, so open
    // it (mid-screen: on a phone it otherwise sits behind the tab bar) and click, again if a redraw got in the way.
    for (let attempt = 1; ; attempt++) {
      try {
        await p.locator(".w-print-menu summary").evaluate((summary) => summary.scrollIntoView({ block: "center" }));
        if (!await p.locator(".w-print-menu").evaluate((menu) => menu.open)) await p.locator(".w-print-menu summary").click();
        await p.locator('[data-act="wh-print-new"]').click({ timeout: 4000 });
        break;
      } catch (error) { if (attempt >= 5) throw error; }
    }
    await p.waitForFunction(() => window.__printed);
    const printed = await p.evaluate(() => window.__printed);
    assert.match(printed, /Bags to process/); assert.match(printed, /Own labels/); assert.equal((printed.match(/Packed by/g) || []).length, 2, `${name}: a packing sheet per new order`);
    assert.match(printed, /Local bike delivery/);
    assert.match(printed, /10 Bike Lane/);
    assert.match(printed, /Roastery collection/);
    assert.doesNotMatch(printed, /£/, "packing sheets carry no prices");
    // Who it's from, on every packing sheet (the owner's request, 16 Dec 2026), with the logo loaded before printing.
    assert.equal((printed.match(/Strangers Coffee Company Ltd/g) || []).length, 2, `${name}: our name on each packing sheet`);
    assert.match(printed, /10 Dove Street, Norwich, NR2 1DE/); assert.match(printed, /sales@strangerscoffee\.com/);
    assert.equal(await p.evaluate(() => [...document.querySelectorAll("#wPrintArea .wp-logo")].every((img) => img.complete && img.naturalWidth > 0)), true, "logo loaded before printing");
    // On paper: the shared dark words on white, with boxes to tick, whatever the screen's theme. The screen keeps its own colours.
    await p.emulateMedia({ media: "print" });
    assert.deepEqual(await p.locator("#wPrintArea").evaluate((area) => {
      const paper = getComputedStyle(area), box = getComputedStyle(area.querySelector(".wp-box"));
      return [paper.color, paper.backgroundColor, box.borderTopStyle, box.borderTopColor, getComputedStyle(area.querySelector(".wp-page")).breakAfter];
    }), ["rgb(11, 18, 32)", "rgb(255, 255, 255)", "solid", "rgb(11, 18, 32)", "page"]);
    await p.emulateMedia({ media: "screen" });
    assert.equal(await p.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--sc-text")), "");
    if (process.env.WHOLESALE_SCREENSHOT_DIR && name === "phone") { await p.emulateMedia({ media: "print" }); await p.pdf({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/packing-sheet.pdf`, format: "A4" }); await p.emulateMedia({ media: "screen" }); }

    await p.evaluate(() => { window.__printed = ""; });
    await p.locator(".w-print-menu summary").click();
    await p.locator('.w-print-menu [data-act="wh-pick-start"]').click(); await p.locator('[data-act="wh-pick"]').first().click();
    assert.equal(await p.locator(".w-picked-count").textContent(), "1 selected");
    assert.equal(await p.locator('[data-act="wh-pick"]').first().getAttribute("aria-pressed"), "true");
    await p.locator('[data-act="wh-print-picked"]').click(); await p.waitForFunction(() => window.__printed);
    assert.equal(((await p.evaluate(() => window.__printed)).match(/Packed by/g) || []).length, 1, `${name}: only the picked order`);
    await p.locator('[data-act="wh-pick-done"]').click(); await p.locator('[data-act="wh-order"]').first().waitFor();
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

// Left to bag (the owner's request, 16 Dec 2026): big orders are often part bagged, so Bags to process leaves out
// coffees ticked in the packing view (and Ready orders) unless All bags is chosen; printing follows the choice.
for (const [screen, viewport] of [["phone", { width: 390, height: 852 }], ["tablet", { width: 820, height: 1180 }]]) for (const colorScheme of ["light", "dark"]) {
  test(`bags to process leaves out what's already bagged on ${screen} ${colorScheme}`, async () => {
    let big = (await call("GET", "/api/admin/wholesale/orders/print?status=New,Preparing")).body.orders.find((row) => row.lines.length === 2);
    if (big.status === "New") {
      const moved = await call("PATCH", `/api/admin/wholesale/orders/${big.id}`, { ifVersion: big.version, status: "Preparing", note: big.note || "", customerId: big.customerId });
      assert.equal(moved.status, 200, moved.text); big = moved.body.order || moved.body;
      const ticked = await call("PATCH", `/api/admin/wholesale/orders/${big.id}/packing`, { ifVersion: big.version, packedLines: [0] });
      assert.equal(ticked.status, 200, ticked.text);
    }
    const ctx = await b.newContext({ viewport, colorScheme, isMobile: viewport.width < 600, hasTouch: true, reducedMotion: "reduce" });
    const [name, value] = ADMIN.split("="); await ctx.addCookies([{ name, value, url: srv.base }]);
    const p = await ctx.newPage(), errors = []; p.on("pageerror", e => errors.push(e.message));
    await p.addInitScript(() => { window.print = () => { window.__printed = document.getElementById("wPrintArea")?.innerText || ""; }; });
    try {
      await p.goto(srv.base + "/admin#wholesale"); await p.locator('[data-act="wh-order"]').first().waitFor();
      await p.locator('[data-act="wh-totals"]').click(); await p.locator(".wp-mode").waitFor();
      await p.locator('[data-sheet="scope"][data-id="open"]').click();
      await p.waitForFunction(() => /already bagged/.test(document.querySelector(".wp-body")?.innerText || ""));
      const tiles = async () => (await p.locator(".wp-body .wp-tiles").innerText()).replace(/\s+/g, " ");
      assert.equal(await p.locator('[data-bag-mode="left"]').getAttribute("aria-pressed"), "true", "Left to bag is the default");
      assert.match(await tiles(), /250 g bags 20 1 kg bags 0 All bags 20 5 kg of coffee/, "the ticked 1 kg line is left out");
      assert.match(await p.locator(".wp-body").innerText(), /6 of 26 bags already bagged, not counted/);
      assert.doesNotMatch(await p.locator(".wp-body").innerText(), /\bnull\b|undefined/);
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
      if (process.env.WHOLESALE_SCREENSHOT_DIR) await p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/bags-left-${screen}-${colorScheme}.png` });
      await p.locator('[data-sheet="print-totals"]').click(); await p.waitForFunction(() => window.__printed);
      assert.match(await p.evaluate(() => window.__printed), /left to bag/);
      await p.evaluate(() => { window.__printed = ""; });
      await p.locator('[data-bag-mode="all"]').click();
      assert.match(await tiles(), /250 g bags 20 1 kg bags 6 All bags 26 11 kg of coffee/, "All bags counts everything");
      await p.locator('[data-sheet="print-totals"]').click(); await p.waitForFunction(() => window.__printed);
      assert.match(await p.evaluate(() => window.__printed), /all bags/);
      await p.locator('[data-bag-mode="left"]').click();
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  });
}
