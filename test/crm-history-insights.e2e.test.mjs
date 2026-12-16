import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { admin, openLocalBrowser, startEditorFixture } from "./editor-integration-fixture.mjs";
import { seedIntelligence, seedIntelligenceInvoices } from "./insights-workspace-fixture.mjs";
import { accountA, accountB, seedAccountingInsights } from "./quickbooks-history-insights-fixture.mjs";

const path = "/api/admin/crm/intelligence?history=";
const shots = process.env.HISTORY_SHOTS;

test("Insights keeps receipts, exact QuickBooks packs and website orders distinct for the company and customer", {timeout:90000}, async t => {
  const fixture = await startEditorFixture();
  t.after(()=>fixture.stop());
  const get = source => fixture.request(admin,path+source,"GET",undefined,fixture.cookie);
  const seed = await seedIntelligence(fixture);
  const {db,profile} = seed;
  assert.equal((await get("payments")).status,409);
  await seedIntelligenceInvoices(fixture,seed);
  assert.deepEqual(await (await get("payments")).json(),{history:null});
  for (const bad of ["other", "coffee&year=2025&year=2026", "orders&branch=a", "payments&year=2025",
    "coffee&year=2025-01", "orders&account=consumer:123", "coffee&account=a&account=b", "payments&contribution=x"]) {
    assert.equal((await get(bad)).status,400,bad);
  }
  assert.equal((await get("coffee&account=wholesale:absent")).status,404);
  const settings = await seedAccountingInsights(db);
  const now = Date.now() - 1000;
  const payment = (id, customer, day, amount) => db.prepare(`INSERT INTO qb_payment_receipts
    (environment,realm_id,payment_id,connection_generation,connection_version,customer_id,customer_name,reference,txn_date,
      currency,total_pence,unapplied_pence,effect,status,reason,sync_token,provider_updated_at,read_started_at,observed_at,evidence_key,write_key)
    VALUES ('production','701',?,'verified-live-generation',3,?,'Twin Cafés','Private customer memo',?,'GBP',?,0,'cash','applied','',0,?,?,?,'','')`)
    .bind(String(id),customer,day,amount,now,now,now);
  await db.batch([
    profile(accountA,"Twin Cafés North"),profile(accountB,"Twin Cafés South"),
    db.prepare(`INSERT INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,phase,scan_started_at,covered_through)
      VALUES ('production','701','verified-live-generation',3,'cdc',?,?)`).bind(now-20000,now),
    payment(201,"51","2023-03-21",6600), payment(202,"51","2024-01-16",14400),
    payment(203,"51","2025-01-15",24000), payment(204,"52","2025-04-01",10800),
    payment(205,"51","2026-03-12",6000),
    db.prepare(`INSERT INTO quickbooks_product_items(environment,realm_id,product_key,item_id,name,sku,created_at)
      VALUES ('production','701','rosalina:half','47','Rosalina','SC21-500G',0)`),
    db.prepare(`UPDATE qb_history_docs SET lines=json_array(json_object('item','47','qty',2,'net',9000))
      WHERE kind='SalesReceipt' AND remote_id='104'`),
  ]);
  assert.deepEqual(await (await get("coffee")).json(),{history:null});
  await settings.enable(true);
  const read = async query => {
    const res = await get(query);
    assert.equal(res.status,200);
    assert.equal(res.headers.get("cache-control"),"no-store");
    const {history} = await res.json();
    assert.doesNotMatch(JSON.stringify(history),/Private customer|@example|Twin Cafés/);
    return history;
  };
  assert.equal((await read("coffee")).grams,6000);
  assert.equal((await read("coffee&account=wholesale:"+accountA)).grams,5000);
  assert.equal((await read("orders&account=wholesale:"+accountA)).grams,1000);
  assert.equal((await read("payments&account=wholesale:"+accountA)).receivedPence,51000);
  assert.equal((await read("payments")).receivedPence,61800);

  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(()=>browser.close());
  if (shots) await mkdir(shots,{recursive:true});
  for (const [width,height,colorScheme] of [[390,844,"dark"],[1440,990,"light"],[320,760,"light"]]) {
    const context = await openLocalBrowser(fixture,browser,{width,height},true,{hasTouch:width<500});
    const page = await context.newPage();
    const errors = [], queries = [];
    page.on("pageerror",e=>errors.push(e.message));
    page.on("request",r=>{if (r.url().includes(path)) queries.push(r.url());});
    page.setDefaultTimeout(8000);
    await page.emulateMedia({colorScheme,reducedMotion:"reduce"});
    await page.goto(admin+"/#crm/intelligence");
    await page.locator(".ci-row").first().waitFor();
    assert.equal(queries.length,0,"the regular trends screen has no historical query cost");
    const panel = page.locator(".ci-history.crm-card");
    const toggle = panel.locator(":scope > summary");
    await toggle.click();
    const cash = panel.getByRole("region",{name:"QuickBooks cash received"});
    const coffee = panel.getByRole("region",{name:"Coffee purchased"});
    await cash.getByText("£618.00",{exact:true}).waitFor();
    await coffee.getByText("6 kg",{exact:true}).waitFor();
    await coffee.getByText("5 kg",{exact:true}).waitFor();
    await coffee.getByText("Partial coffee mix").waitFor();
    await page.evaluate(()=>document.fonts.ready);
    const fit = async () => {
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
      assert.ok(await panel.locator("select").evaluateAll(all=>all.every(node=>node.clientHeight>=42 && node.scrollWidth<=node.clientWidth+1)));
    };
    await fit();
    if (shots) {
      await toggle.evaluate(el=>window.scrollBy(0,el.getBoundingClientRect().top-73));
      await page.screenshot({path:shots+"/history-"+width+".png",animations:"disabled"});
      if (width<500) {
        await coffee.evaluate(el=>window.scrollBy(0,el.getBoundingClientRect().top-73));
        await page.screenshot({path:shots+"/coffee-"+width+".png",animations:"disabled"});
      }
    }
    await coffee.getByText("Coffee by year").click();
    const annual = coffee.getByRole("list",{name:"Coffee weight by calendar year"});
    assert.equal(await annual.getByRole("listitem").count(),4);
    const in2025 = annual.getByRole("listitem").filter({hasText:"2025"});
    assert.match(await in2025.innerText(),/3 kg/);
    assert.match(await in2025.innerText(),/£200.00 ex VAT · Partial mix/);
    if (shots && width===1440) {
      await page.screenshot({path:shots+"/annual-coffee.png",animations:"disabled"});
    }
    await coffee.getByLabel("Coffee year").selectOption("2025");
    await annual.waitFor({state:"detached"});
    await coffee.getByText("3 kg",{exact:true}).waitFor();
    await coffee.getByLabel("Coffee source").selectOption("orders");
    await coffee.getByText("Campo Santo",{exact:true}).first().waitFor();
    assert.equal(await coffee.getByLabel("Coffee year").inputValue(),"");
    assert.equal(await coffee.locator(".ci-history-total strong").innerText(),"1 kg");
    assert.equal(await cash.locator(".ci-history-total strong").innerText(),"£618.00");
    if (width===390) {
      await page.route("**/api/admin/crm/intelligence?history=coffee", r=>r.fulfill({status:503,json:{message:"Try later"}}),{times:1});
      await coffee.getByLabel("Coffee source").selectOption("coffee");
      await coffee.getByRole("button",{name:"Retry"}).click();
      await coffee.getByText("6 kg",{exact:true}).waitFor();
      assert.equal(await cash.locator(".ci-history-total strong").innerText(),"£618.00");
      assert.equal(queries.filter(q=>q.endsWith("history=payments")).length,1);
    }
    await page.evaluate(()=>document.documentElement.setAttribute("data-hide-figures",""));
    assert.equal(await panel.isVisible(),false);
    assert.doesNotMatch(await page.locator("body").ariaSnapshot(),/£618|Campo Santo/);
    await page.evaluate(()=>document.documentElement.removeAttribute("data-hide-figures"));
    await toggle.click();
    const row = page.locator(".ci-row").filter({hasText:"Twin Cafés North"});
    await row.locator(":scope > summary").click();
    const local = row.locator(".ci-account-history");
    await local.locator(":scope > summary").click();
    await local.getByText("£510.00",{exact:true}).waitFor();
    await local.locator(".ci-history-total strong").filter({hasText:"5 kg"}).waitFor();
    assert.doesNotMatch(await local.innerText(),/£618|Rosalina/);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
    assert.deepEqual(errors,[]);
    await context.close();
  }
  await db.prepare("UPDATE crm_features SET enabled=0 WHERE id='account.ledger'").run();
  for (const source of ["payments","coffee","orders"]) assert.equal((await get(source)).status,409);
});
