// The staff orders page for staff with wholesale orders access: quick next step, status and internal note saved
// from the order, bags to process, printing (window.print stubbed: the pages are #wPrintArea) and customers, on a
// phone and an iPad. No prices anywhere. Needs Playwright with Chromium.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }
let srv, b, ADMIN, STAFF, BUYER;
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  assert.ok(r.ok, `${method} ${path}: ${r.status} ${text}`);
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}
before(async () => {
  srv = await startServer({ writeLimit: 4000 });
  b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const c = (await call("POST", "/api/admin/wholesale/customers", { business: "Lune Café", contact: "Sam Buyer", email: "sam@lune.example", phone: "01603 000000", address: "1 Elm Hill", postcode: "NR3 1HN", status: "Active" })).body.customer;
  const account = (await call("POST", `/api/admin/wholesale/customers/${c.id}/account`, { username: "lune" })).body;
  BUYER = (await call("POST", "/api/wholesale/auth/change-password", { username: "lune", password: account.temporaryPassword, newPassword: "lune-own-password" }, null)).cookie;
  for (const lines of [[{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 6, price: 1800 }], [{ productId: "campo", pack: "quarter", grind: "filter", quantity: 12, price: 500 }]]) {
    const session = (await call("GET", "/api/wholesale/session", undefined, BUYER)).body;
    const placed = await call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), lines, delivery: "Roastery collection", reference: "", customerVersion: session.customer.version }, BUYER);
    assert.equal(placed.status, 201, placed.text);
  }
  const staff = (await call("POST", "/api/admin/users", { name: "Sam Packer", username: "packer", role: "staff", password: "temporary-password" })).body.user;
  assert.equal((await call("PUT", `/api/admin/users/${staff.id}/orders-access`, { ifVersion: 0, enabled: true })).status, 200);
  STAFF = (await call("POST", "/api/auth/change", { username: "packer", password: "temporary-password", newPassword: "packer-own-password" }, null)).cookie;
});
after(async () => { await b?.close(); await srv?.stop(); });

test("granted staff move orders along, keep notes, print and look up customers", async () => {
  for (const [name, viewport, isMobile] of [["phone", { width: 390, height: 844 }, true], ["iPad", { width: 1180, height: 820 }, false]]) {
    const ctx = await b.newContext({ viewport, isMobile, hasTouch: isMobile });
    const [n, v] = STAFF.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    await ctx.addInitScript(() => { window.print = () => { window.__printed = document.getElementById("wPrintArea")?.innerText || ""; }; });
    if(name==="iPad")await controlOrderRefresh(ctx);
    const p = await ctx.newPage(); const errors = []; p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(srv.base + "/orders"); await p.locator("[data-order-id]").first().waitFor();
    const nav = p.locator("#viewTabs");
    const navPosition = () => nav.evaluate(node => {
      const rect = node.getBoundingClientRect();
      return { left: rect.left, top: rect.top + window.scrollY, width: rect.width };
    });
    const ordersNav = await navPosition();
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth) <= viewport.width + 1, `${name}: the orders toolbar fits`);

    // The queue opens packing directly. Opening it is read-only until staff start preparation.
    const quick = p.locator("[data-quick]").first(), id = await quick.getAttribute("data-quick");
    assert.equal(await quick.innerText(), "Pack order");
    await quick.press("Enter");
    await p.locator("#mobilePacking").getByRole("button", { name: "Start preparing" }).click();
    await p.locator("#mobilePacking").getByRole("button", { name: "Mark ready" }).waitFor();
    const after = (await call("GET", "/api/admin/wholesale")).body.orders.find((o) => o.id === id);
    assert.equal(after.status, "Preparing");
    await p.keyboard.press("Escape");
    await p.waitForFunction(id => document.activeElement?.dataset.quick === id, id, { timeout: 3000 });

    // Status and internal note from the order.
    await p.locator(`[data-order-id="${id}"]`).click(); await p.locator("#editNote").waitFor();
    if(name==="iPad"){
      // A queue check that started before focus must not detach the note
      // while the software keyboard is opening, before the first input.
      const check=Promise.withResolvers();
      await p.route("**/api/staff-orders/orders?**", route=>check.resolve(route), {times:1});
      await p.evaluate(()=>window.refreshOrders());
      const blocked=await check.promise;
      await p.locator("#editNote").focus();
      await blocked.continue();
      await p.locator('#orderList[aria-busy="false"]').waitFor({state:"attached"});
      assert.equal(await p.locator("#editNote:focus").count(),1);
      await p.keyboard.insertText(`Shelf 3 (${name})`);
    }else await p.locator("#editNote").fill(`Shelf 3 (${name})`);
    await p.locator("#editStatus").selectOption("Ready"); await p.locator("#saveOrder").click();
    await p.waitForFunction(() => document.querySelector("#orderDetail .pill")?.textContent === "Ready");
    const saved = (await call("GET", "/api/admin/wholesale")).body.orders.find((o) => o.id === id);
    assert.deepEqual([saved.status, saved.note], ["Ready", `Shelf 3 (${name})`]);
    assert.ok(!(await p.locator("#orderDialog").innerText()).includes("£"));
    await p.locator("#doneOrder").click();

    // Bags to process and printing.
    await p.getByRole("button", { name: "Order tools", exact: true }).click();
    await p.getByRole("button", { name: "Bags to process" }).click(); await p.locator("#totalsBody").waitFor();
    await p.locator("#totalsScope button", { hasText: "New & preparing" }).click();
    await p.waitForFunction(() => document.querySelector("#totalsBody .wp-tiles,#totalsBody .wp-empty"));
    await p.locator("#closeTotals").click();
    await p.getByRole("button", { name: "Select orders" }).click();
    await p.locator("[data-order-id]").first().click(); assert.equal(await p.locator(".picked-count").textContent(), "1 selected");
    await p.getByRole("button", { name: "Print selected" }).click(); await p.waitForFunction(() => window.__printed);
    const printed = await p.evaluate(() => window.__printed);
    assert.match(printed, /Bags to process/); assert.equal((printed.match(/Packed by/g) || []).length, 1); assert.doesNotMatch(printed, /£/);
    await p.getByRole("button", { name: "Done" }).click();

    // Customers, read-only.
    await nav.getByRole("button", { name: "Tabs", exact: true }).click();
    await p.locator("#tabList[aria-busy=false]").waitFor();
    assert.deepEqual(await navPosition(), ordersNav, `${name}: navigation stays in place on Tabs`);
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth) <= viewport.width + 1, `${name}: the tabs fit`);
    await nav.getByRole("button", { name: "Customers" }).click();
    await p.locator("[data-customer-id]").first().waitFor();
    assert.deepEqual(await navPosition(), ordersNav, `${name}: navigation stays in place on Customers`);
    await p.locator("[data-customer-id]").first().click();
    const customer = await p.locator("#customerDetail").innerText();
    assert.match(customer, /Lune Café/); assert.match(customer, /sam@lune\.example/); assert.match(customer, /NR3 1HN/);
    assert.equal(await p.locator("#customerDialog input,#customerDialog select,#customerDialog textarea").count(), 0);
    await p.locator("#doneCustomer").click();
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth) <= viewport.width + 1, `${name}: the customer directory fits`);
    assert.deepEqual(errors, []);
    // Put the order back for the next screen size.
    const reset = (await call("GET", "/api/admin/wholesale")).body.orders.find((o) => o.id === id);
    await call("PATCH", `/api/admin/wholesale/orders/${id}`, { ifVersion: reset.version, status: "New", customerId: reset.customerId, note: "" });
    await ctx.close();
  }
  // The new-order email's button links to /orders#<id>: it opens that order, even when it's no longer open.
  const order = (await call("GET", "/api/admin/wholesale")).body.orders.find((o) => o.preview === false);
  await call("PATCH", `/api/admin/wholesale/orders/${order.id}`, { ifVersion: order.version, status: "Dispatched", customerId: order.customerId, note: "" });
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const [n, v] = STAFF.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
  const p = await ctx.newPage();
  await p.goto(`${srv.base}/orders#${order.id}`); await p.locator("#orderDialog[open]").waitFor();
  assert.equal(await p.locator("#orderDetail .detail-id").textContent(), order.id);
  assert.equal(new URL(p.url()).hash, "", "the link is used once");
  await ctx.close();
});

test("a failed queue packing lookup leaves the staff member on the same order to retry", async () => {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
  try {
    const [name, value] = STAFF.split("=");
    await ctx.addCookies([{ name, value, url: srv.base }]);
    const page = await ctx.newPage();
    await page.route("**/api/staff-orders/orders?*", async route => {
      const response = await route.fetch(), data = await response.json();
      delete data.detail;
      await route.fulfill({ response, json: data });
    });
    await page.goto(srv.base + "/orders");
    const pack = page.locator("#orderList [data-quick]").filter({ hasText: "Pack order" }).first();
    const id = await pack.getAttribute("data-quick");
    const request = "**/api/staff-orders/orders/" + id;
    await page.route(request, route => route.fulfill({ status: 503, json: { message: "The packing list could not be loaded." } }), { times: 1 });
    await pack.press("Enter");
    await page.locator("#toast", { hasText: "could not be loaded" }).waitFor();
    assert.equal(await page.locator("#orderDialog").isVisible(), false);
    assert.ok(await pack.evaluate(button => button === document.activeElement));
    await pack.press("Enter");
    await page.locator("#mobilePacking").getByRole("heading", { name: "Pack by coffee" }).waitFor();
  } finally { await ctx.close(); }
});

test("bag totals keep the current selection while an earlier request finishes", async () => {
  const ctx = await b.newContext({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });
  const [name, value] = STAFF.split("=");
  await ctx.addCookies([{ name, value, url: srv.base }]);
  const page = await ctx.newPage();
  let releaseOld, markOld;
  const oldRequest = new Promise(resolve => { markOld = resolve; });
  const holdOld = new Promise(resolve => { releaseOld = resolve; });
  const scope = response => new URL(response.url()).searchParams.get("status");
  await page.route("**/api/staff-orders/print?*", async route => {
    if (scope(route.request()) !== "New") { await route.continue(); return; }
    markOld();
    await holdOld;
    await route.fulfill({ status: 200, json: { orders: [] } });
  });
  try {
    await page.goto(srv.base + "/orders");
    await page.getByRole("button", { name: "Order tools", exact: true }).click();
    await page.getByRole("button", { name: "Bags to process" }).click();
    await oldRequest;
    assert.equal(await page.locator("#printTotals").isDisabled(), true);
    const newScope = page.getByRole("button", { name: "New & preparing" });
    await newScope.focus();
    await newScope.press("Space");
    await page.locator("#totalsBody .wp-meta").filter({ hasText: "new and preparing orders" }).waitFor();
    assert.equal(await newScope.evaluate(node => document.activeElement === node), true);
    const response = page.waitForResponse(item => new URL(item.url()).pathname === "/api/staff-orders/print" && scope(item) === "New");
    releaseOld();
    await (await response).finished();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.match(await page.locator("#totalsBody").innerText(), /new and preparing orders/);
    assert.equal(await page.locator("#printTotals").isEnabled(), true);
  } finally {
    releaseOld();
    await page.unrouteAll({ behavior: "wait" });
    await ctx.close();
  }
});

// A tracking link can be added while the order is still being prepared (delivery orders only), and it's saved with
// the next step, so the customer's shipped email can include it.
test("staff add a tracking link while preparing a delivery order", async () => {
  const session = (await call("GET", "/api/wholesale/session", undefined, BUYER)).body;
  const sent = (await call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 6, price: 1800 }], delivery: "Delivery", reference: "", customerVersion: session.customer.version }, BUYER)).body.order;
  const collected = (await call("GET", "/api/admin/wholesale")).body.orders.find((o) => o.preview === false && o.delivery === "Roastery collection" && o.id !== sent.id);
  for (const [name, viewport, isMobile, colorScheme] of [["phone", { width: 390, height: 844 }, true, "dark"], ["iPad", { width: 1180, height: 820 }, false, "light"]]) {
    const ctx = await b.newContext({ viewport, isMobile, hasTouch: isMobile, colorScheme });
    const [n, v] = STAFF.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    const p = await ctx.newPage(); const errors = []; p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(srv.base + "/orders"); await p.locator(`[data-order-id="${sent.id}"]`).waitFor();
    await p.getByRole("button", { name: "Order tools", exact: true }).click();
    // A collection doesn't ask for one.
    if (isMobile) await p.getByRole("combobox", { name: "Order status" }).selectOption("all");
    else await p.locator("#statusFilters button", { hasText: "All orders" }).click();
    await p.locator(`[data-order-id="${collected.id}"]`).click(); await p.locator("#editNote").waitFor();
    assert.equal(await p.locator("#trackingField").isHidden(), true, `${name}: no tracking box for a collection`);
    await p.locator("#doneOrder").click();
    // A delivery does, from the start.
    await p.locator(`[data-order-id="${sent.id}"]`).click(); await p.locator("#editNote").waitFor();
    assert.equal(await p.locator("#trackingField").isVisible(), true, `${name}: tracking box while ${(await call("GET", "/api/admin/wholesale")).body.orders.find((o) => o.id === sent.id).status}`);
    assert.match(await p.locator("#trackingField").innerText(), /goes in the customer's shipped email/);
    const link = `https://track.example/${name}`;
    await p.locator("#editTracking").fill(link);
    if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/staff-tracking-${name}.png` });
    await p.locator("#saveOrder").click();
    await p.waitForFunction((l) => document.querySelector("#orderDetail a.tracking")?.href === l, link);
    assert.equal((await call("GET", "/api/admin/wholesale")).body.orders.find((o) => o.id === sent.id).trackingUrl, link);
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test("wide Staff and Admin desks share packing and only dispatch after confirmation",{timeout:90000},async()=>{
  const session=(await call("GET","/api/wholesale/session",undefined,BUYER)).body;
  const {order}= (await call("POST","/api/wholesale/orders",{
    requestId:crypto.randomUUID(),delivery:"Delivery",reference:"PACK-DESK",customerVersion:session.customer.version,
    lines:[{productId:"brazil",pack:"kilo",grind:"beans",quantity:6,price:1800},{productId:"campo",pack:"quarter",grind:"filter",quantity:4,price:500}],
    customerNote:"Leave at the side door."
  },BUYER)).body;
  let adminLive;
  async function browserPage(cookie,path,scheme,width=1920){
    const context=await b.newContext({viewport:{width,height:1080},colorScheme:scheme});
    if(cookie===ADMIN)await context.routeWebSocket("**/api/live",socket=>{adminLive=socket;});
    const [name,value]=cookie.split("=");await context.addCookies([{name,value,url:srv.base}]);
    const page=await context.newPage(),errors=[];page.on("pageerror",error=>errors.push(error.message));
    await page.goto(srv.base+path);return {context,page,errors};
  }
  const read=async()=> (await call("GET","/api/admin/wholesale/orders?q="+order.id)).body.orders[0];
  const phone=await browserPage(STAFF,"/orders","dark",390);
  try{
    const {page}=phone;
    await page.locator(`[data-order-id="${order.id}"]`).click();
    await page.locator("#editNote").fill("Keep this draft while packing");
    await page.locator("#orderDialog").getByRole("button",{name:"Open packing list",exact:true}).click();
    await page.locator("#mobilePacking").getByRole("heading",{name:"Pack by coffee"}).waitFor();
    assert.equal(await page.locator("#orderEdit").isHidden(),true);
    const destination = page.locator("#mobilePacking summary", { hasText: "Delivery address" });
    await destination.focus();
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "closeOrder", "a disclosure stays in the dialog's keyboard order");
    await page.getByRole("button",{name:"Back to details",exact:true}).click();
    assert.equal(await page.locator("#editNote").inputValue(),"Keep this draft while packing");
    assert.deepEqual(phone.errors,[]);
  }finally{await phone.context.close();}
  const staff=await browserPage(STAFF,"/orders","dark");
  try{
    const {page}=staff,desk=page.locator("#packingDesk"),totals=page.locator("#deskBagTotals");
    await page.locator(`[data-order-id="${order.id}"]`).click();
    const checkActionRow = async next => {
      const buttons = ["Open order", "Print order", next].map(name => desk.getByRole("button", { name, exact: true }));
      await buttons[2].waitFor();
      for (const width of [1240, 1920]) {
        await page.setViewportSize({ width, height: 1080 });
        // Measure the whole row together while the panel's entrance animation is running.
        const elements = await Promise.all([desk, ...buttons].map(locator => locator.elementHandle()));
        const [bounds, open, print, advance] = await page.evaluate(nodes =>
          nodes.map(node => node.getBoundingClientRect().toJSON()), elements);
        assert.ok([open, print, advance].every(rect => rect.width > 0 && rect.height > 0),
          `all packing actions are visible at ${width}px`);
        assert.ok(open.x >= bounds.x && advance.x + advance.width <= bounds.x + bounds.width, "packing actions fit the active order panel");
        assert.ok(open.x + open.width < print.x && print.x + print.width < advance.x, "packing actions have space between them");
        const centres = [open, print, advance].map(box => box.y + box.height / 2);
        assert.ok(Math.max(...centres) - Math.min(...centres) <= 1, `${next} shares the order action row at ${width}px`);
      }
    };
    await checkActionRow("Start preparing");
    if(process.env.SHOT_DIR)await desk.screenshot({path:`${process.env.SHOT_DIR}/wholesale-packing-action-row.png`,animations:"disabled"});
    await desk.getByRole("button", { name: "Open order", exact: true }).click();
    await page.locator("#orderDialog[open] .detail-id").waitFor();
    assert.equal(await page.locator("#orderDetail .detail-id").innerText(), order.id);
    await page.locator("#closeOrder").click();
    await page.evaluate(() => { window.print = () => { window.__printed = document.querySelector("#wPrintArea .wp-order")?.textContent; }; });
    await desk.getByRole("button", { name: "Print order", exact: true }).click();
    await page.waitForFunction(id => window.__printed?.includes(id), order.id);
    await desk.getByRole("button",{name:"Start preparing"}).click();
    await checkActionRow("Mark ready");
    await desk.getByRole("checkbox").first().waitFor();
    assert.equal(await desk.getByRole("button",{name:"Mark ready"}).isDisabled(),true);
    await desk.getByRole("checkbox").first().check();
    await page.waitForFunction(()=>document.querySelector("#packingDesk [data-pack-line='0']:enabled")?.checked&&!document.querySelector("#packingDesk .wp-saving"));
    assert.equal(await desk.getByRole("button",{name:"Mark ready"}).isDisabled(),true);
    assert.deepEqual((await read()).packedLines,[0]);
    await totals.getByRole("button",{name:"Packed",exact:true}).click();
    assert.match(await totals.innerText(),new RegExp(`${order.lines[0].quantity} bags`));
    assert.doesNotMatch(await page.locator("#orderWorkspace").innerText(),/£/);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    if(process.env.SHOT_DIR)await page.screenshot({path:`${process.env.SHOT_DIR}/staff-packing-desktop.png`,animations:"disabled"});
    assert.deepEqual(staff.errors,[]);
  }finally{await staff.context.close();}
  const admin=await browserPage(ADMIN,"/admin#wholesale/orders","light");
  try{
    const {page}=admin;
    await page.getByRole("group",{name:"Work stage"}).getByRole("button",{name:"Packing",exact:true}).click();
    await page.locator(`[data-act="wh-order"][data-id="${order.id}"]`).click();
    const preview=page.getByRole("region",{name:"Order preview"});
    if(process.env.SHOT_DIR)await page.screenshot({path:`${process.env.SHOT_DIR}/admin-order-queue-desktop.png`,animations:"disabled"});
    await preview.getByRole("button",{name:"Continue packing",exact:true}).click();
    const desk=page.getByRole("region",{name:"Order processing"});
    assert.equal(await desk.getByRole("checkbox").first().isChecked(),true);
    await desk.getByRole("checkbox").nth(1).check();
    await page.waitForFunction(()=>document.querySelector("#wPackChecklist [data-pack-next]:enabled"));
    if(process.env.SHOT_DIR)await page.screenshot({path:`${process.env.SHOT_DIR}/admin-packing-desktop.png`,animations:"disabled"});
    // Hold the first shipping module while the status change is broadcast. The
    // 50–150 ms live refresh must not supersede this user-initiated transition.
    const shipping = Promise.withResolvers();
    await page.route("**/admin/wholesale-shipping.js*", route => shipping.resolve(route), {times:1});
    await desk.getByRole("button",{name:"Mark ready"}).click();
    const moduleRequest=await shipping.promise;
    assert.ok(adminLive);
    adminLive.send(JSON.stringify({accounts:999999,docs:1,rota:1}));
    await page.waitForTimeout(250);
    await moduleRequest.continue();
    await page.locator("#wRoyalMailForm").waitFor({timeout:10000});
    assert.equal((await read()).status,"Ready");
    assert.equal(await page.locator(`[data-act="wh-order"][data-id="${order.id}"]`).count(),0,"the ready order leaves the To pack queue but stays in the inspector");
    assert.equal(await page.locator("#wRoyalMailForm").getByRole("button",{name:"Confirm dispatch",exact:true}).count(),0);
    assert.equal((await read()).status,"Ready");
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    assert.deepEqual(admin.errors,[]);
  }finally{await admin.context.close();}
  const dispatch=await browserPage(STAFF,"/orders","light",1440);
  try{
    const {page}=dispatch,desk=page.locator("#packingDesk");
    await page.locator(`[data-order-id="${order.id}"]`).click();
    await desk.locator("[data-royal-mail]").click();
    await page.getByRole("button",{name:"Use another courier"}).click();
    await page.locator("#dispatchDialog[open]").waitFor();
    assert.equal((await read()).status,"Ready");
    await page.locator("#deskTracking").fill("https://track.example/pack-desk");
    await page.getByRole("button",{name:"Mark dispatched",exact:true}).click();
    await page.locator("#dispatchDialog").waitFor({state:"hidden"});
    const latest=await read();
    assert.deepEqual([latest.status,latest.trackingUrl],["Dispatched","https://track.example/pack-desk"]);
    assert.deepEqual(dispatch.errors,[]);
  }finally{await dispatch.context.close();}
});

test("staff follow a delivery from receipt through checked packing into its Royal Mail parcel",async t=>{
  const customer=(await call("GET","/api/wholesale/session",undefined,BUYER)).body.customer;
  const {order}=(await call("POST","/api/wholesale/orders",{
    requestId:crypto.randomUUID(),delivery:"Delivery",customerVersion:customer.version,reference:"GUIDED-PACK",
    customerNote:"Please include the brew card.",
    lines:[{productId:"brazil",pack:"kilo",grind:"beans",quantity:1,price:1800}]
  },BUYER)).body;
  const context=await b.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  t.after(()=>context.close());
  const [name,value]=STAFF.split("=");await context.addCookies([{name,value,url:srv.base}]);
  const page=await context.newPage(),carrierWrites=[];
  page.on("request",req=>{if(req.method()!=="GET"&&req.url().includes("/shipping"))carrierWrites.push(req.url());});
  await page.goto(srv.base+"/orders");
  await page.locator(`[data-quick="${order.id}"]`).click();
  const packing=page.locator("#mobilePacking");
  await packing.getByText(/Please include the brew card/).waitFor();
  await packing.getByRole("button",{name:"Start preparing"}).click();
  const packed=packing.getByRole("button",{name:"Mark ready"});
  assert.equal(await packed.isDisabled(),true);
  await packing.getByRole("checkbox").check();
  await packed.click();
  const shipping=page.locator("#shippingDialog[open]");
  await shipping.getByRole("list",{name:"Delivery journey"}).waitFor();
  assert.equal(await shipping.getByRole("button",{name:"Mark dispatched"}).count(),0);
  assert.deepEqual(carrierWrites,[]);
  const saved=(await call("GET","/api/admin/wholesale/orders?q="+order.id)).body.orders[0];
  assert.deepEqual([saved.status,saved.packedLines],["Ready",[0]]);
});

async function controlOrderRefresh(context) {
  await context.addInitScript(() => {
    const repeat = window.setInterval.bind(window);
    window.setInterval = (callback, delay, ...args) => {
      if (delay !== 15000) return repeat(callback, delay, ...args);
      window.refreshOrders = callback;
      return repeat(callback, 60000, ...args);
    };
  });
}

// Ticks show at once even on a slow connection (the owner's report, 26 Nov 2026), "Mark all coffees as bagged" ticks
// every line, and Back moves an order to the stage before.
test("packing ticks show at once, all can be ticked together, and an order can go back a stage",{timeout:120000},async()=>{
  const session=(await call("GET","/api/wholesale/session",undefined,BUYER)).body;
  const {order}=(await call("POST","/api/wholesale/orders",{requestId:crypto.randomUUID(),delivery:"Roastery collection",reference:"QUICK-TICKS",customerVersion:session.customer.version,
    lines:[{productId:"brazil",pack:"kilo",grind:"beans",quantity:6,price:1800},{productId:"campo",pack:"quarter",grind:"filter",quantity:4,price:500},{productId:"brazil",pack:"quarter",grind:"beans",quantity:2,price:500}]},BUYER)).body;
  const read=async()=>(await call("GET","/api/admin/wholesale/orders?q="+order.id)).body.orders[0];
  const prep=await read();
  await call("PATCH","/api/admin/wholesale/orders/"+order.id,{ifVersion:prep.version,customerId:prep.customerId,status:"Preparing"});
  for(const [width,height,scheme] of [[390,844,"light"],[820,1180,"dark"]]){
    const context=await b.newContext({viewport:{width,height},colorScheme:scheme,isMobile:width<500,hasTouch:true});
    const [name,value]=STAFF.split("=");await context.addCookies([{name,value,url:srv.base}]);
    await controlOrderRefresh(context);
    const page=await context.newPage(),errors=[];page.on("pageerror",error=>errors.push(error.message));
    // Hold the first request until both ticks are visible. This exercises
    // a slow connection independently of browser scheduling or machine speed.
    const firstSave = Promise.withResolvers();
    let saves=0;
    await page.route("**/packing",async route=>{
      if(++saves===1)await firstSave.promise;
      else await new Promise(r=>setTimeout(r,1500));
      await route.continue();
    });
    try{
      await page.goto(srv.base+"/orders");
      await page.locator(`[data-order-id="${order.id}"]`).click();
      const wide=await page.locator("#packingDesk").isVisible();
      if(!wide)await page.locator("#orderDialog").getByRole("button",{name:"Pack order",exact:true}).click();
      const host=page.locator(wide?"#packingDesk":"#mobilePacking");
      await host.getByRole("heading",{name:"Pack by coffee"}).waitFor();
      const boxes=host.locator("[data-pack-line]");
      const requested=page.waitForRequest("**/packing");
      await Promise.all([requested,boxes.nth(0).check()]);
      await boxes.nth(1).check();
      assert.deepEqual([await boxes.nth(0).isChecked(),await boxes.nth(1).isChecked()],[true,true],
        "both ticks land before the first save has come back");
      await host.locator(".wp-saving").waitFor();
      firstSave.resolve();
      await host.locator(".wp-saving").waitFor({state:"detached",timeout:10000});
      assert.deepEqual((await read()).packedLines,[0,1]);
      assert.ok(saves<=2,`quick ticks are merged into the next save (${saves})`);
      await boxes.nth(0).uncheck();
      await host.getByRole("button",{name:"Mark all coffees as bagged"}).click();
      assert.equal(await boxes.evaluateAll(list=>list.every(box=>box.checked)),true);
      if(process.env.SHOT_DIR)await page.screenshot({path:`${process.env.SHOT_DIR}/packing-ticks-${width}-${scheme}.png`,animations:"disabled"});
      await host.getByRole("button",{name:"Mark ready"}).click();
      await host.getByRole("button",{name:"Back to Preparing"}).waitFor({timeout:10000});
      assert.deepEqual([(await read()).status,(await read()).packedLines],["Ready",[0,1,2]]);
      await host.getByRole("button",{name:"Back to Preparing"}).click();
      await host.getByRole("button",{name:"Back to Received"}).waitFor({timeout:10000});
      assert.deepEqual([(await read()).status,(await read()).packedLines],["Preparing",[0,1,2]],"going back keeps the ticks");
      await host.getByRole("button",{name:"Back to Received"}).click();
      const confirm = page.getByRole("dialog", {name:/back to Received/i});
      await confirm.waitFor();
      assert.match(await confirm.innerText(), /The ticks on its coffees will be cleared/);
      assert.equal(await confirm.getByRole("button", {name:"Cancel"}).evaluate(el => el === document.activeElement), true);
      await page.keyboard.press("Escape");
      await confirm.waitFor({state:"hidden"});
      assert.deepEqual([(await read()).status,(await read()).packedLines],["Preparing",[0,1,2]]);
      // A check already in flight must not replace the order under the confirmation.
      const delayed = Promise.withResolvers();
      await page.route("**/api/staff-orders/orders?**", route => delayed.resolve(route), { times: 1 });
      await page.evaluate(() => window.refreshOrders());
      const refresh = await delayed.promise;
      await host.getByRole("button",{name:"Back to Received"}).click();
      await confirm.waitFor();
      await refresh.continue();
      await page.locator('#orderList[aria-busy="false"]').waitFor({state:"attached"});
      let moves = 0;
      page.on("request", request => {
        if (request.method() === "PATCH" && new URL(request.url()).pathname === "/api/staff-orders/orders/" + order.id) moves++;
      });
      await confirm.getByRole("button", {name:"Move to Received"}).click();
      await host.getByRole("button",{name:"Start preparing",exact:true}).waitFor({timeout:10000});
      assert.equal(moves, 1, "the accepted move is submitted exactly once after the check");
      const reset = await read();
      assert.deepEqual([reset.status,reset.packedLines ?? []],["New",[]],"returning to Received clears the saved packing ticks");
      assert.equal(await host.getByRole("progressbar",{name:"Bags packed"}).getAttribute("value"),"0");
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      assert.deepEqual(errors,[]);
      const again=await read();
      await call("PATCH","/api/admin/wholesale/orders/"+order.id,{ifVersion:again.version,customerId:again.customerId,status:"Preparing"});
    }finally{firstSave.resolve();await context.close();}
  }
});

for (const width of [390, 1440]) {
  test(`packing ticks keep keyboard focus and the delivery address open at ${width}px`, { timeout: 60000 }, async () => {
    const session = (await call("GET", "/api/wholesale/session", undefined, BUYER)).body;
    const { order } = (await call("POST", "/api/wholesale/orders", {
      requestId: crypto.randomUUID(), delivery: "Delivery", customerVersion: session.customer.version,
      lines: [
        { productId: "brazil", pack: "kilo", grind: "beans", quantity: 6, price: 1800 },
        { productId: "campo", pack: "quarter", grind: "filter", quantity: 4, price: 500 },
      ],
    }, BUYER)).body;
    await call("PATCH", "/api/admin/wholesale/orders/" + order.id, {
      ifVersion: order.version, customerId: order.customerId, status: "Preparing",
    });
    const phone = width < 500;
    const context = await b.newContext({ viewport: { width, height: 844 }, isMobile: phone, hasTouch: phone });
    const [name, value] = STAFF.split("=");
    await context.addCookies([{ name, value, url: srv.base }]);
    const page = await context.newPage();
    const { promise: maySave, resolve: releaseSave } = Promise.withResolvers();
    let rejection;
    await page.route("**/orders/" + order.id + "/packing", async route => {
      if (rejection) {
        await rejection;
        return route.fulfill({ status: 409, json: { error: "Order changed." } });
      }
      await maySave;
      await route.continue();
    });
    try {
      await page.goto(srv.base + "/orders");
      await page.locator(phone ? `[data-quick="${order.id}"]` : `[data-order-id="${order.id}"]`).click();
      const host = page.locator(phone ? "#mobilePacking" : "#packingDesk");
      await host.getByRole("heading", { name: "Pack by coffee" }).waitFor();
      const address = host.locator(".packing-destination");
      await address.locator("summary").click();
      await address.getByText(/1 Elm Hill/).waitFor();

      const boxes = host.getByRole("checkbox");
      const first = boxes.nth(0);
      const second = boxes.nth(1);
      const saving = host.getByRole("status").filter({ hasText: "Saving packing changes" });
      // A live redraw may replace a control between resolving its handle and
      // evaluating it. Query the current control and its focus in one read.
      const focused = async control => (await control.and(page.locator(":focus")).count()) === 1;
      await first.press("Space");
      await saving.waitFor();
      assert.ok(await first.isChecked(), `${width}px shows the tick before the save`);
      assert.deepEqual([await focused(first), await address.getAttribute("open") !== null], [true, true],
        `${width}px keeps the active checkbox and address after the tick`);
      await page.keyboard.press("Tab");
      assert.ok(await focused(second), `${width}px can tab directly to the next coffee`);

      releaseSave();
      await saving.waitFor({ state: "detached" });
      assert.deepEqual([await focused(second), await address.getAttribute("open") !== null], [true, true],
        `${width}px keeps the current checkbox and address when the save returns`);
      const saved = (await call("GET", "/api/admin/wholesale/orders?q=" + order.id)).body.orders[0];
      assert.deepEqual(saved.packedLines, [0]);

      rejection = Promise.resolve();
      await second.press("Space");
      const reload = host.getByRole("button", { name: "Reload order" });
      await reload.waitFor();
      assert.ok(await focused(reload), `${width}px focuses recovery when the active checkbox becomes disabled`);
      assert.ok(await second.isDisabled());
      assert.equal(await second.isChecked(), false);
      assert.ok(await address.getByText(/1 Elm Hill/).isVisible());
      await page.keyboard.press("Enter");
      await reload.waitFor({ state: "detached" });
      assert.ok(await focused(second), `${width}px returns focus to the next unchecked coffee after reload`);
      assert.ok(await address.getByText(/1 Elm Hill/).isVisible());

      const refused = Promise.withResolvers();
      rejection = refused.promise;
      try {
        await host.getByRole("button", { name: "Mark all coffees as bagged" }).press("Enter");
        await saving.waitFor();
        assert.ok(await focused(host.getByRole("button", { name: "Mark ready" })),
          `${width}px focuses the next step when all coffees are ticked`);
      } finally {
        refused.resolve();
      }
      await reload.waitFor();
      assert.ok(await focused(reload), `${width}px focuses recovery when Mark all is refused`);
      await page.route(url => url.pathname === "/api/staff-orders/orders" && url.searchParams.get("view") === "queue",
        route => route.fulfill({ status: 503 }));
      await page.keyboard.press("Enter");
      await page.getByText("Orders could not be verified. Reconnect, then try again.").waitFor();
      assert.equal(await boxes.count(), 0, "an unverified queue leaves no stale checklist controls");
      assert.equal(await page.locator("#orderDialog[open]").count(), 0);
    } finally {
      releaseSave();
      await context.close();
    }
  });
}

test("Staff Wholesale dialogs keep their controls and keyboard focus on a small screen", async () => {
  const business = "LongWholesaleBusiness".repeat(5);
  await call("POST", "/api/admin/wholesale/customers", {
    business, contact: "Tab holder", status: "Active", autoTab: true,
  });
  const context = await b.newContext({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
  const [name, value] = STAFF.split("=");
  await context.addCookies([{ name, value, url: srv.base }]);
  await controlOrderRefresh(context);
  let finishRefresh;
  try {
    const page = await context.newPage();
    await page.goto(srv.base + "/orders");
    const row = page.locator("#orderList [data-order-id]").first();
    await row.press("Enter");
    const details = page.locator("#orderDialog .dialog-body");
    await details.waitFor();
    assert.ok(await details.evaluate(element => {
      element.scrollTop = element.scrollHeight;
      return element.scrollTop;
    }) > 0, "order details can be scrolled");
    await page.keyboard.press("Escape");
    assert.equal(await row.evaluate(element => element === document.activeElement), true);
    await row.press("Enter");
    await details.waitFor();
    assert.equal(await details.evaluate(element => element.scrollTop), 0, "reopened details start at the summary");
    assert.equal(await page.evaluate(() => document.activeElement.id), "orderTitle");
    let startedRefresh;
    const waitingForRefresh = new Promise(resolve => { startedRefresh = resolve; });
    const refreshCanFinish = new Promise(resolve => { finishRefresh = resolve; });
    const ordersRequest = "**/api/staff-orders/orders?**";
    await page.route(ordersRequest, async route => {
      startedRefresh();
      await refreshCanFinish;
      await route.continue();
    });
    await page.evaluate(() => { window.refreshOrders(); });
    await waitingForRefresh;
    await page.keyboard.press("Escape");
    finishRefresh();
    await page.locator('#orderList[aria-busy="false"]').waitFor();
    assert.equal(await page.locator("#orderDialog[open]").count(), 0, "background refresh does not reopen dismissed details");
    await page.unroute(ordersRequest);

    await row.press("Enter");
    await details.waitFor();
    // An unchanged page keeps the same nodes. Edit the selected order from
    // another request to exercise focus restoration after a real replacement.
    async function refreshAfterEdit(id, note) {
      const path = "/api/staff-orders/orders/" + encodeURIComponent(id);
      const { order } = (await call("GET", path, undefined, STAFF)).body;
      await call("PATCH", path, { ifVersion: order.version, status: order.status, note }, STAFF);
      await page.evaluate(() => { window.refreshOrders(); });
    }
    const original = await row.elementHandle();
    await refreshAfterEdit(await row.getAttribute("data-order-id"), "Updated at the phone");
    await page.waitForFunction(element => !element.isConnected, original);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.activeElement.matches("#orderList [data-order-id]"), null, { timeout: 3000 });
    assert.ok(await row.evaluate(element => element === document.activeElement), "the replacement queue row regains keyboard focus");

    const newOrder = page.locator("#newOrder");
    await newOrder.press("Enter");
    const cancel = page.locator("#newOrderFoot").getByRole("button", { name: "Cancel", exact: true });
    await page.locator("#newOrderForm .no-found button").first().waitFor();
    await cancel.focus();
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "closeNewOrder");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await cancel.evaluate(element => element === document.activeElement), true);
    await page.keyboard.press("Escape");
    assert.equal(await newOrder.evaluate(element => element === document.activeElement), true);

    await page.locator('#viewTabs [data-view="tabs"]').click();
    await page.locator(".tab-card", { hasText: business }).press("Enter");
    const tab = page.locator("#tabDialog[open]");
    assert.equal(await tab.locator("#tabTitle").textContent(), business);
    assert.equal(await tab.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const close = element.querySelector("#closeTab").getBoundingClientRect();
      return element.scrollWidth <= element.clientWidth + 1 && close.right <= bounds.right;
    }), true, "a long tab title leaves the close button inside the dialog");
    const tabWidth = (await tab.boundingBox()).width;
    await page.keyboard.press("Escape");
    await page.locator("#sectionNewOrder").press("Enter");
    assert.equal((await page.locator("#newOrderDialog[open]").boundingBox()).width, tabWidth, "phone dialogs use the same side gutters");
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(srv.base + "/orders/#orders");
    const deskOpener = page.getByRole("button", { name: "Open order", exact: true });
    await deskOpener.press("Enter");
    await details.waitFor();
    const deskOriginal = await deskOpener.elementHandle();
    await refreshAfterEdit(await deskOpener.getAttribute("data-desk-order-detail"), "Updated at the desktop");
    await page.waitForFunction(element => !element.isConnected, deskOriginal);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.activeElement.matches("[data-desk-order-detail]"), null, { timeout: 3000 });
    assert.ok(await deskOpener.evaluate(element => element === document.activeElement), "the replacement desk button regains keyboard focus");

  } finally {
    finishRefresh?.();
    await context.close();
  }
});
