import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { startServer, SETUP_CODE } from "./harness.mjs";
import { openWholesaleBasket, openWholesaleOrders } from "./wholesale-ui-helpers.mjs";

let server, browser, admin, buyer, packer;
async function call(method, path, data, cookie = admin) {
  const response = await fetch(server.base + path, {
    method, headers: {"content-type":"application/json", ...(cookie ? {cookie} : {})},
    ...(data ? {body:JSON.stringify(data)} : {}),
  });
  const text = await response.text();
  assert.ok(response.ok, path + ": " + text);
  const session = response.headers.getSetCookie().find(value => /^sf(bb|_wholesale)_session=[\w-]/.test(value));
  return {body:JSON.parse(text), cookie:session?.split(";")[0]};
}
async function contextFor(cookie, width, height) {
  const mobile = width < 700;
  const context = await browser.newContext({viewport:{width,height},hasTouch:mobile,isMobile:mobile,
    reducedMotion:"reduce",colorScheme:mobile ? "dark" : "light"});
  const [name,value] = cookie.split("=");
  await context.addCookies([{name,value,url:server.base}]);
  return context;
}
before(async () => {
  server = await startServer({writeLimit:3000});
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  admin = (await call("POST","/api/auth/setup",{name:"Casey Evans",username:"owner",password:"owner-password",code:SETUP_CODE})).cookie;
  const {user} = (await call("POST","/api/admin/users",{name:"Casey Porter",username:"packer",role:"staff",password:"temporary-password"})).body;
  await call("PUT","/api/admin/users/"+user.id+"/orders-access",{ifVersion:0,enabled:true});
  packer = (await call("POST","/api/auth/change",{username:"packer",password:"temporary-password",newPassword:"packer-own-password"},null)).cookie;
  const {customer} = (await call("POST","/api/admin/wholesale/customers",{business:"Market Lane Coffee",status:"Active",
    contact:"Alex",phone:"01603 000000",email:"alex@example.test",address:"12 Market Lane, Norwich",postcode:"NR2 1AB",localBikeDelivery:true})).body;
  const account = (await call("POST","/api/admin/wholesale/customers/"+customer.id+"/account",{username:"market"})).body;
  buyer = (await call("POST","/api/wholesale/auth/change-password",{username:"market",password:account.temporaryPassword,newPassword:"market-lane-coffee"})).cookie;
});
after(async () => { await browser?.close(); await server?.stop(); });

for(const [screen,width,height] of [["phone",390,844],["desktop",1440,900]]) {
  test("eligible customer checks out and staff pack and hand over bike order on "+screen, async () => {
    const customer = await contextFor(buyer,width,height), staff = await contextFor(packer,width,height);
    try {
      const trade = await customer.newPage();
      await trade.goto(server.base+"/wholesale/");
      await trade.locator('#products[aria-busy="false"]').waitFor();
      const coffee = trade.locator(".product-card").first();
      await coffee.locator("input[type=number]").fill("8");
      await coffee.locator("button[type=submit]").click();
      await openWholesaleBasket(trade);
      await trade.getByRole("radio",{name:"Local bike delivery",exact:true}).check();
      assert.equal(await trade.locator("#basket-delivery-label").innerText(),"Local bike delivery");
      await trade.locator("#review-order").click();
      await trade.locator("#review-dialog[open]").waitFor();
      assert.equal(await trade.locator("#review-delivery-label").innerText(),"Local bike delivery");
      const placed = trade.waitForResponse(r => r.request().method()==="POST" && new URL(r.url()).pathname==="/api/wholesale/orders");
      await trade.locator("#submit-preview-order").click();
      const response = await placed, {order} = await response.json();
      assert.equal(response.status(),201);
      assert.equal(order.delivery,"Local bike delivery");

      const page = await staff.newPage(), errors = [], postal = [];
      page.on("pageerror",e=>errors.push(e.message));
      page.on("request",r=>{ if(r.url().includes(order.id+"/shipping"))postal.push(r.url()); });
      await page.goto(server.base+"/orders");
      const row = page.locator(`[data-order-id="${order.id}"]`);
      let workspace;
      if(screen==="phone"){
        await page.locator(`[data-quick="${order.id}"]`).click();
        workspace=page.locator("#mobilePacking");
      } else {
        await row.click();
        workspace=page.locator("#packingDesk");
      }
      await workspace.getByRole("button",{name:"Start preparing"}).click();
      await workspace.locator("[data-pack-line]").first().check();
      await workspace.getByRole("button",{name:"Review parcel"}).click();
      const modal=page.locator("#dispatchDialog[open]");
      const gross=modal.getByLabel("Packed weight (kg)"), boxes=modal.getByLabel("Number of boxes");
      await boxes.fill("2");await gross.fill("0.1");
      await modal.getByRole("button",{name:"Mark ready"}).click();
      assert.equal(await gross.evaluate(input=>input.validity.rangeUnderflow),true);
      await gross.fill("8.425");
      const saving = page.waitForResponse(r=>r.request().method()==="PATCH" && r.url().endsWith("/orders/"+order.id));
      await modal.getByRole("button",{name:"Mark ready"}).click();
      const saved = await saving;
      assert.equal(saved.status(),200,await saved.text());
      assert.deepEqual((await saved.json()).order.bikeParcel,{boxes:2,weightGrams:8425});
      await modal.waitFor({state:"hidden"});

      // Reopen the order to verify the persisted values and the correct handover action.
      await page.reload();
      await row.click();
      const detail = screen==="phone"?page.locator("#orderDialog"):page.locator("#packingDesk");
      await detail.getByText("Ready for courier pickup").waitFor();
      await detail.getByText("2 boxes · 8.425 kg packed").waitFor();
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      if(process.env.SHOT_DIR)await page.screenshot({path:process.env.SHOT_DIR+"/bike-order-"+screen+".png"});
      await detail.getByRole("button",{name:"Hand to courier"}).click();
      await modal.getByRole("button",{name:"Confirm handover"}).click();
      await modal.waitFor({state:"hidden"});
      const after=(await call("GET","/api/staff-orders/orders/"+order.id)).body.order;
      assert.equal(after.status,"Dispatched");
      assert.deepEqual(after.bikeParcel,{boxes:2,weightGrams:8425});
      await trade.reload();
      await openWholesaleOrders(trade);
      const history = trade.locator(`[data-history-order="${order.id}"]`);
      await history.getByText("Handed to the local bike courier.").waitFor();
      await history.locator("summary").click();
      await history.locator(".history-lines").getByText("Local bike delivery",{exact:true}).waitFor();
      assert.equal(await history.getByRole("link",{name:/track delivery/i}).count(),0);

      await page.locator("#newOrder").click();
      const draft = page.locator("#newOrderDialog");
      await draft.locator("#noSearch").fill("Market Lane");
      await draft.getByRole("button",{name:/Market Lane Coffee/}).click();
      const method = draft.getByLabel("Fulfilment");
      await method.waitFor();
      assert.deepEqual(await method.locator("option").allTextContents(), ["Roastery collection","Local bike delivery"]);
      await method.selectOption("Local bike delivery");
      await draft.locator(".no-address").getByText("12 Market Lane, Norwich, NR2 1AB").waitFor();
      const creating = page.waitForResponse(r => r.request().method()==="POST" && r.url().endsWith("/api/staff-orders/orders"));
      await draft.locator("#placeOrder").click();
      const created=await creating;
      assert.equal(created.status(),201,await created.text());
      const staffOrder=(await created.json()).order;
      assert.equal(staffOrder.delivery,"Local bike delivery");
      await page.locator("#orderDialog[open]").getByRole("heading",{name:"Local bike delivery"}).waitFor();
      await page.locator("#closeOrder").click();
      await page.locator("#orderToolsToggle").click();
      await page.getByRole("button",{name:"Select orders",exact:true}).click();
      await page.locator(`[data-order-id="${staffOrder.id}"]`).click();
      const batch=page.locator("#batchBar");
      assert.ok(await batch.getByRole("button",{name:"Mark ready"}).isDisabled());
      assert.ok(await batch.getByRole("button",{name:"Mark dispatched"}).isDisabled());
      await batch.getByRole("button",{name:"Review bike order"}).click();
      await workspace.getByRole("button",{name:"Start preparing"}).waitFor();
      assert.deepEqual(postal,[]);
      assert.deepEqual(errors,[]);
    } finally {await customer.close();await staff.close();}
  });
}
