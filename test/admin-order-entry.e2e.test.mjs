import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startEditorFixture, openLocalBrowser, admin } from "./editor-integration-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const entry = "/api/admin/wholesale/order-entry/";

test("Admin can take a wholesale order, open it for packing and recover a lost reply without leaving Orders", {timeout:60000}, async t => {
  const fixture = await startEditorFixture();
  let browser;
  t.after(async () => { await browser?.close(); await fixture.stop(); });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  for (const [business, status] of [["Lune Café","Active"],["Pine Café","On hold"],["River Café","Active"]]) {
    const customer = await fixture.request(admin, "/api/admin/wholesale/customers", "POST", {
      business, contact:"Sam Buyer", email:business.split(" ")[0].toLowerCase()+"@coffee.example",
      ...(business === "River Café" ? {} : {address:"1 Elm Hill", postcode:"NR3 1HN"}), status,
    }, fixture.cookie);
    assert.ok(customer.ok, await customer.text());
  }
  const context = await openLocalBrowser(fixture, browser, {width:1440,height:900}, true);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const faults = [], posts = [], foreign = [];
  page.on("pageerror", error => faults.push(error.message));
  page.on("request", req => {
    const url = new URL(req.url());
    if (url.origin !== admin || url.pathname.startsWith("/api/staff-orders/")) foreign.push(url.href);
    if (url.pathname === entry+"orders" && req.method() === "POST") posts.push(req.postDataJSON());
  });
  const sheet = page.locator("#newOrderDialog");
  await page.goto(admin + "/#overview");
  await page.locator(".admin-new:visible").click();
  await page.locator('#sheet a[href="#wholesale/orders/new"]').click();
  await sheet.locator("#noSearch").waitFor();
  await page.route("**"+entry+"catalogue?*", route => route.fulfill({
    status:503, json:{message:"Catalogue unavailable"},
  }), {times:1});
  await sheet.getByRole("button",{name:/Lune Café/}).click();
  await sheet.getByText("Catalogue unavailable").waitFor();
  // The catalogue response must replace the contact from the earlier search.
  const results = await fixture.request(admin, entry+"customers?q=Lune", "GET", undefined, fixture.cookie);
  const [lune] = (await results.json()).customers;
  const contactUpdate = await fixture.request(admin, "/api/admin/wholesale/customers/"+lune.id, "PUT", {
    business:lune.business, contact:lune.contact, email:"changed@coffee.example", status:lune.status, ifVersion:lune.version,
  }, fixture.cookie);
  assert.equal(contactUpdate.ok,true,await contactUpdate.text());
  await sheet.getByRole("button",{name:"Retry catalogue"}).click();
  await sheet.locator("#noCoffee-1").waitFor();
  await sheet.getByText("changed@coffee.example").waitFor();
  await sheet.locator("#noRef").fill("Private Lune reference");
  await sheet.locator("#noNote").fill("Only for Lune");
  await sheet.locator("#noTab").check();
  await sheet.getByLabel("Fulfilment").selectOption("Delivery");
  await sheet.getByRole("button",{name:"Change customer"}).click();
  await sheet.getByRole("button",{name:/River Café/}).click();
  assert.equal(await sheet.locator("#noRef").inputValue(),"");
  assert.equal(await sheet.locator("#noNote").inputValue(),"");
  assert.equal(await sheet.locator("#noTab").isChecked(),false);
  assert.equal(await sheet.getByLabel("Fulfilment").inputValue(),"Roastery collection");
  await sheet.getByLabel("Fulfilment").selectOption("Delivery");
  await sheet.getByText(/No delivery address saved/).waitFor();
  const submit = sheet.locator("#placeOrder");
  assert.equal(await submit.isDisabled(),true);
  await sheet.getByLabel("Fulfilment").selectOption("Roastery collection");
  assert.equal(await submit.isDisabled(),false);
  await sheet.getByRole("button",{name:"Add another coffee"}).click();
  for (const count of ["","0","2.5","1000","999"]) {
    await sheet.getByLabel("Bags of coffee 2").fill(count);
    assert.equal(await submit.isDisabled(),true,"Invalid or combined quantity "+count);
  }
  await sheet.getByLabel("Bags of coffee 2").fill("2");
  assert.equal(await submit.isDisabled(),false);
  await page.goBack();
  await page.waitForURL(admin + "/#overview");
  await sheet.waitFor({state:"detached"});
  assert.equal(posts.length,0);

  await page.goto(admin + "/#wholesale/orders/all");
  await page.getByRole("link",{name:"New order",exact:true}).click();
  const find = sheet.getByRole("searchbox",{name:"Find the customer"});
  await find.waitFor();
  assert.equal(await sheet.getByRole("button",{name:/Pine Café/}).isDisabled(), true);
  await find.fill("Lune");
  await page.keyboard.press("Escape");
  await page.locator(".w-new-order:focus").waitFor();
  assert.equal(new URL(page.url()).hash, "#wholesale/orders/all");

  for (const [width, height] of [[1440,900],[360,740]]) {
    const lost = width < 500;
    await page.setViewportSize({width,height});
    if (lost) {
      await page.goto(admin + "/#wholesale/orders/new");
      await page.route("**"+entry+"orders", async route => {
        const result = await fixture.request(admin, entry+"orders", "POST", route.request().postDataJSON(), fixture.cookie);
        assert.equal(result.status, 201, await result.text());
        await route.abort("failed");
      }, {times:1});
    } else await page.locator(".w-new-order").click();
    await sheet.getByRole("button",{name:/Lune Café/}).click();
    await sheet.getByLabel("Order source").selectOption("Phone");
    assert.equal(await sheet.locator("#noEmail").isChecked(),false);
    await sheet.getByLabel("Fulfilment").selectOption("Delivery");
    await sheet.getByText(/1 Elm Hill/).waitFor();
    await sheet.locator("#noCoffee-1").selectOption("brazil");
    await sheet.getByLabel("Bags of coffee 1").fill("3");
    await sheet.locator("#noRef").fill("Office order "+width);
    assert.match(await sheet.locator("#noTotals").innerText(), /3 bags · 3 kg/);
    assert.ok(await sheet.evaluate(node => [node, node.querySelector("form")].every(el => el.scrollWidth <= el.clientWidth+1)));
    assert.ok(await sheet.locator("#placeOrder").evaluate(node => node.getBoundingClientRect().bottom <= innerHeight));
    if (process.env.SHOT_DIR) await page.screenshot({path:process.env.SHOT_DIR+"/admin-entry-"+width+".png", animations:"disabled"});
    await sheet.locator("#placeOrder").click();
    if (lost) {
      await sheet.getByRole("alert").waitFor();
      await page.reload();
      await page.getByRole("link",{name:"Check submitted order"}).click();
      assert.equal(await sheet.locator("input,select,textarea").count(),0);
      await sheet.getByRole("button",{name:"Check submitted order"}).click();
    }
    await page.locator("#sheet .w-order-sheet").waitFor();
    assert.equal(posts.length, lost ? 2 : 1);
    assert.ok(posts.at(-1).customerVersion > lune.version);
    const id = "WS-"+posts.at(-1).requestId.replaceAll("-","").toUpperCase();
    assert.equal(page.url(),admin+"/#wholesale/orders?order="+id);
    assert.match(await page.locator("#sheet").innerText(), /Lune Café/);
    assert.equal(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith("sc.staffOrders.pending."))),false);
    await page.keyboard.press("Escape");
  }
  assert.deepEqual(foreign,[]);
  assert.deepEqual(faults,[]);
});

test("Every Orders view keeps the same routes, including unavailable Online orders and Royal Mail subpages", async t => {
  const fixture = await startEditorFixture();
  let browser;
  t.after(async () => { await browser?.close(); await fixture.stop(); });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  const context = await openLocalBrowser(fixture, browser, {width:375,height:812}, true, {hasTouch:true});
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const faults = [];
  page.on("pageerror", error => faults.push(error.message));
  const tabs = page.getByRole("navigation",{name:"Order views"});
  const postal = page.getByRole("navigation",{name:"Royal Mail workspace"});
  const verify = async (view, name) => {
    await page.locator(view).waitFor();
    assert.equal(await tabs.count(), 1);
    assert.equal(await tabs.locator('[aria-current="page"]').textContent(),name);
    assert.deepEqual(await tabs.getByRole("link").allTextContents(),["Fulfilment","Online","Tracking","History"]);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth+1));
  };
  await page.route("**/api/admin/consumer",route => route.fulfill({json:{connected:false,readiness:[]}}));
  await page.goto(admin + "/#consumer/orders");
  await verify(".consumer-unconnected","Online");
  await tabs.getByText("Tracking").click();
  await verify("#wTrackedParcels","Tracking");
  for (const [button,host] of [
    ["Dispatch queue","#wDispatchQueue"],["Labels","#wLabelLibrary"],
    ["Delivery issues","#wDeliveryIssues"],["Daily handover","#wCollectionHandover"],
  ]) {
    await postal.getByRole("button",{name:button,exact:true}).click();
    await verify(host,"Fulfilment");
    assert.equal(await postal.locator('[aria-current="page"]').textContent(),button);
    if (process.env.SHOT_DIR) await page.screenshot({path:process.env.SHOT_DIR+"/admin-"+host.slice(1)+".png",animations:"disabled"});
  }
  await page.goBack();
  await verify("#wDeliveryIssues","Fulfilment");
  await tabs.getByText("History").click();
  await verify("#wOrdersTitle","History");
  await tabs.getByText("Online").click();
  await verify(".consumer-unconnected","Online");
  await tabs.getByText("Fulfilment").click();
  await verify("#wOrdersTitle","Fulfilment");
  assert.equal(await page.evaluate(() => typeof window.SCWholesaleOrderEntry),"undefined");
  const release = Promise.withResolvers();
  await page.route("**/shared/wholesale-order-entry.js*", async route => {
    await release.promise;
    await route.fallback();
  }, {times:1});
  try {
    await Promise.all([page.waitForRequest("**/shared/wholesale-order-entry.js*"), page.locator(".w-new-order").click()]);
    await page.getByRole("button",{name:"Close new order"}).click();
  } finally { release.resolve(); }
  await page.waitForFunction(() => !!window.SCWholesaleOrderEntry);
  await page.locator(".w-new-order:focus").waitFor();
  assert.equal(await page.locator("#newOrderDialog").count(),0);
  await page.locator(".w-new-order").click();
  await page.locator("#newOrderDialog #noSearch").waitFor();
  assert.deepEqual(faults,[]);
});
