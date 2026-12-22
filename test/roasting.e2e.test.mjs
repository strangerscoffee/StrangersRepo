// Real Admin, local D1 and local browser. Keep these fixtures off live order and provider routes.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");
const hub = "/api/admin/roasting";
let worker, browser, cookie;
async function api(body, path = hub) {
  const response = await fetch(worker.base + path, {
    headers: { "content-type": "application/json", origin: worker.base, ...(cookie ? { cookie } : {}) },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.ok(response.ok, path + " " + response.status + " " + text.slice(0, 250));
  if (!cookie) cookie = response.headers.getSetCookie().find(c => /^sfbb_session=[\w-]/.test(c)).split(";")[0];
  return JSON.parse(text);
}

before(async () => {
  worker = await startServer();
  await api({ username: "roaster", name: "Alex Green", password: "production-lab-pass", code: SETUP_CODE }, "/api/auth/setup");
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const { today, rows } = await api();
  const tomorrow = new Date(Date.parse(today) + 86400000).toISOString().slice(0,10);
  const orders = [
    ["River Mill", "brazil", 48, today],
    ["Canopy Kitchen", "rocko", 30, today],
    ["The Yard", "decaf", 24, today],
    ["Garden House", "fine-city", 18, today],
    ["High Street", "house", 12, today],
    ["Bridge Lane", "house", 20, tomorrow],
    ["West Gardens", "decaf", 8, null],
  ];
  const values = orders.map(([business, productId, quantity, dispatchDate], i) => {
    const data = {
      preview: false, reference: "Order " + (101 + i), business, customerId: "coffee-" + i,
      createdAt: Date.now(), delivery: "Roastery collection", status: "New", dispatchDate,
      grams: quantity * 1000, packs: quantity,
      lines: [{ productId, title: rows.find(r => r.coffee === productId).title, quantity, grams: 1000, grind: "beans", pack: "kilo" }],
    };
    return "('order','WS-" + String(i + 1).padStart(32,'0') + "','" + JSON.stringify(data).replaceAll("'","''") + "',1," + Date.now() + ")";
  });
  await worker.sqlAsync("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES" + values.join(","));
  // Keep one coffee for the full UI flow. The other rows verify isolation.
  const start = await api();
  assert.equal(start.demandGrams, 132000);
  for (const [coffee, code, grams, count] of [["rocko", "ET-202", 60000, 6000], ["decaf", "CO-012", 12000, 5000],
    ["fine-city", "FC-401", 60000, 6000], ["house", "HB-103", 25000, 12000]]) {
    await api({ action: "lot", requestId: crypto.randomUUID(), coffee, code, supplier: "Cedar Coffee", grams });
    await api({ action: "stock", countedDay: start.today, requestId: crypto.randomUUID(), coffee, ifVersion: start.rows.find(r => r.coffee === coffee).stockVersion, grams: count });
  }
});
after(async () => { await browser?.close(); await worker?.stop(); });

async function visit(t, width, height, colorScheme) {
  const context = await browser.newContext({ viewport: {width, height}, colorScheme, isMobile: width < 600, hasTouch: width < 600 });
  t.after(() => context.close());
  const [name, value] = cookie.split("=");
  await context.addCookies([{ name, value, url: worker.base }]);
  const page = await context.newPage(), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(worker.base + "/admin#roasting");
  await page.locator('#main[aria-busy="false"] .rh-hub').waitFor();
  await page.evaluate(() => document.fonts.ready);
  return { page, errors };
}
const tab = async (page, id) => {
  const target = page.locator('.rh-tabs [data-id="' + id + '"]');
  await target.click();
  await page.locator('.rh-tabs [aria-current="page"][data-id="' + id + '"]').waitFor();
};
async function fits(page, label) {
  const overflow = await page.evaluate(() => {
    const viewport = document.documentElement.clientWidth;
    const box = document.querySelector("#scrim:not([hidden]) #sheet") || document.querySelector(".rh-hub");
    const spills = [...box.querySelectorAll("input,select,textarea,button")].filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && (r.left < -1 || r.right > viewport + 1);
    });
    // Check that a squeezed grid did not turn labels into one-character columns.
    const broken = [...box.querySelectorAll(".rh-tabs button,.rh-hero dt,.rh-product strong")].filter(el => {
      if (!el.offsetWidth || !el.firstChild || el.firstChild.nodeType !== 3) return false;
      const range = document.createRange();
      return [...el.firstChild.data.matchAll(/\S+/g)].some(([word], i, words) => {
        range.setStart(el.firstChild, words[i].index);
        range.setEnd(el.firstChild, words[i].index + word.length);
        return range.getClientRects().length > 1;
      });
    });
    return { viewport: Math.max(0, document.documentElement.scrollWidth - viewport), broken:broken.map(el=>el.innerText),
      spills: spills.map(el => el.name || el.dataset.act || el.textContent.slice(0,35)) };
  });
  assert.deepEqual(overflow, { viewport: 0, broken: [], spills: [] }, label);
}
async function shot(page, name) {
  if (!process.env.WHOLESALE_SCREENSHOT_DIR) return;
  await page.locator("#toast").waitFor({state:"hidden"});
  await page.evaluate(() => { window.scrollTo(0, 0); document.activeElement.blur(); });
  await page.mouse.move(0,0);
  await page.screenshot({ path: process.env.WHOLESALE_SCREENSHOT_DIR + "/roasting-" + name + ".png", animations: "disabled", fullPage: page.viewportSize().width > 600 });
}
async function save(page, action, fields) {
  const form = page.locator("#sheet form");
  for (const [name, value] of Object.entries(fields)) {
    const field = form.locator('[name="' + name + '"]');
    if (await field.evaluate(node => node.tagName === "SELECT")) await field.selectOption(value);
    else await field.fill(value);
  }
  await fits(page, action);
  const [result] = await Promise.all([
    page.waitForResponse(r => r.url() === worker.base + hub && r.request().method() === "POST" && r.request().postDataJSON().action === action),
    form.locator('button[type="submit"]').click(),
  ]);
  assert.equal(result.status(), 200, await result.text());
  await page.locator("#scrim").waitFor({ state: "hidden" });
  await page.locator('#main[aria-busy="false"] .rh-hub').waitFor();
}

test("A late Roastery refresh keeps the trace search draft and selection until Enter", async t => {
  const { page, errors } = await visit(t, 1440, 1024, "light");
  await tab(page, "trace");
  const query = page.locator("#rhQuery");
  const pause = Promise.withResolvers();
  await page.route("**" + hub, async route => {
    await pause.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await page.locator("[data-act=rh-refresh]").click();
    await page.locator('#main[aria-busy="true"]').waitFor();
    await query.fill("BR-2641");
    await query.evaluate(input => input.setSelectionRange(3, 7, "backward"));
  } finally { pause.resolve(); }
  await page.locator('#main[aria-busy="false"]').waitFor();
  assert.deepEqual(await query.evaluate(input => [document.activeElement === input, input.value,
    input.selectionStart, input.selectionEnd, input.selectionDirection]), [true, "BR-2641", 3, 7, "backward"]);
  assert.equal(await page.locator("[data-act=rh-clear]").count(), 0);
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Clear “BR-2641”" }).waitFor();
  await page.locator("[data-act=rh-clear]").click();
  await page.waitForFunction(() => document.activeElement?.id === "rhQuery" && !document.activeElement.value);
  assert.deepEqual(errors, []);
});

test("Admin turns open demand into a roast plan and traces a held batch through release", { timeout: 90000 }, async t => {
  const { page, errors } = await visit(t, 1440, 1024, "light");
  const act = key => page.locator('.rh-hub [data-act="rh-' + key + '"]');
  await page.getByRole("heading", {name: "Stock to check"}).waitFor();
  await tab(page, "plan");
  await act("settings").click();
  await save(page, "settings", {chargeGrams: "11.4", yieldGrams: "9.6"});
  await tab(page, "stock");
  await shot(page, "stock");
  // Saving the settings also sends a live update, whose own read can land while the lots are being filtered. Filtering
  // that read the server would do it every time, so one pass with no reads is enough.
  let requests;
  const checkRequest = r => { if (r.url().includes(hub)) requests.push(r.url()); };
  page.on("request", checkRequest);
  for (let tries = 0; tries < 3 && requests?.length !== 0; tries++) {
    requests = [];
    await page.fill("#rhLotQuery", "cedar 202");
    assert.equal(await page.locator('.rh-lots [data-act="rh-lot"]:visible').count(), 1);
    await page.locator("#rhLotCount").filter({ hasText:"1 of 4 lots" }).waitFor();
    await page.fill("#rhLotQuery", "absent supplier");
    await page.getByText("No matching lots.", { exact:false }).waitFor();
    await act("lot-clear").click();
    assert.equal(await page.locator('.rh-lots [data-act="rh-lot"]:visible').count(), 4);
    assert.equal(await page.evaluate(() => document.activeElement.id), "rhLotQuery");
  }
  page.off("request", checkRequest);
  assert.deepEqual(requests, [], "local lot filtering must not read the server");
  const other = page.locator(".rh-stock details");
  await other.locator("summary").press("Enter");
  assert.ok(await other.locator("[data-act=rh-count]").first().isVisible());
  await other.locator("summary").press("Enter");
  assert.ok(await other.locator("[data-act=rh-count]").first().isHidden());
  await act("add").click();
  await save(page, "lot", {coffee: "brazil", code: "BR-2641", supplier: "Alto Mogiana", grams: "120"});
  await act("lot").filter({hasText: "BR-2641"}).waitFor();
  await page.locator('.rh-hub [data-act="rh-count"][data-id="brazil"]').click();
  await save(page, "stock", {grams: "9.6"});
  await tab(page, "today");
  const lotId = (await api()).lots.find(l => l.code === "BR-2641").id;
  await act("log").click();
  await save(page, "batch", {lotId, greenGrams: "11.4", roastedGrams: "9.6", status: "held", note: "Balanced cocoa & hazelnut"});
  await act("batch").filter({hasText: "On hold"}).waitFor();
  const row = async () => (await api()).rows.find(r => r.coffee === "brazil");
  const held = await row();
  assert.deepEqual([held.greenGrams, held.heldGrams, held.remainingGrams], [108600, 9600, 38400]);
  await tab(page, "trace");
  const query = page.getByRole("searchbox", {name:/Batch, lot/});
  await query.fill("BR-2641");
  await query.press("Enter");
  await page.locator('.rh-filter').filter({hasText: "BR-2641"}).waitFor();
  await act("held").click();
  await page.locator('.rh-filter [aria-pressed="true"]').waitFor();
  await tab(page, "batches");
  await act("batch").filter({hasText: "Alex Green"}).waitFor();
  assert.equal(await act("held").getAttribute("aria-pressed"), "true");
  await tab(page, "trace");
  assert.equal(await query.inputValue(), "BR-2641");
  await shot(page, "trace");
  await act("clear").click();
  await page.waitForFunction(() => document.activeElement?.id === "rhQuery" && !document.activeElement.value);
  assert.equal(await act("held").getAttribute("aria-pressed"), "true");
  await act("held").click();
  await page.locator('.rh-filter [aria-pressed="false"]').waitFor();
  await act("batch").filter({hasText: "Alto Mogiana"}).click();
  await page.locator("#sheet").getByText("Balanced cocoa & hazelnut").waitFor();
  await page.locator("#sheet").getByRole("button", {name: "Release batch"}).click();
  await save(page, "release", {});
  await act("batch").filter({hasText: "Released"}).waitFor();
  const released = await row();
  assert.deepEqual([released.greenGrams, released.releasedGrams, released.remainingGrams, released.batchesNeeded],
    [108600, 9600, 28800, 3], "release reduces planned demand without consuming green twice");
  await page.reload();
  await page.locator(".rh-hero").getByText("Left to roast").waitFor();
  await fits(page, "today");
  await shot(page, "desktop");
  if (process.env.WHOLESALE_SCREENSHOT_DIR) {
    await page.emulateMedia({ colorScheme: "dark" });
    await shot(page, "desktop-dark");
    await page.emulateMedia({ colorScheme: "light" });
  }
  await tab(page, "plan");
  await page.locator(".rh-plan [data-id=brazil]").filter({hasText:"28.8 kg"}).waitFor();
  await fits(page, "plan");
  await shot(page, "plan");
  await page.evaluate(() => { window.print = () => { window.printedPlan = document.querySelector(".rh-paper")?.innerText; }; });
  await act("print").click();
  await page.waitForFunction(() => window.printedPlan);
  assert.match(await page.evaluate(() => window.printedPlan), /River Mill/);
  assert.equal(await page.locator(".rh-paper").count(), 0);
  // It still prints, dark on white, once Orders has loaded the packing sheets' own print styles.
  await page.evaluate(() => window.SCAdminAssets.load("wh-confirm"));
  await page.emulateMedia({ media: "print" });
  assert.deepEqual(await page.evaluate(() => {
    const paper = document.body.appendChild(Object.assign(document.createElement("section"), { className: "rh-paper", textContent: "Plan" }));
    const { display, color } = getComputedStyle(paper), background = getComputedStyle(document.body).backgroundColor;
    paper.remove();
    return { display, color, background };
  }), { display: "block", color: "rgb(11, 18, 32)", background: "rgb(255, 255, 255)" });
  await page.emulateMedia({ media: "screen" });
  assert.deepEqual(errors, []);
});

for (const [width,height,scheme] of [[390,844,"dark"], [320,700,"light"]]) {
  test("Roasting Hub fits a " + width + "px " + scheme + " phone and can expand plan coverage", async t => {
    const { page, errors } = await visit(t, width, height, scheme);
    await fits(page, "today");
    assert.equal(await page.locator(".rh-scope [data-act=rh-refresh]").count(), 1);
    await shot(page, "phone-" + width);
    if (process.env.WHOLESALE_SCREENSHOT_DIR) {
      await page.screenshot({path: process.env.WHOLESALE_SCREENSHOT_DIR + "/roasting-review-" + width + ".png", animations:"disabled", fullPage:true});
    }
    await page.locator(".rh-scope [data-act=rh-scope]").first().click();
    await page.locator('#sheet [name=ahead]').selectOption("1");
    await page.locator('#sheet [name=undated]').check();
    await fits(page, "plan coverage");
    await page.locator('#sheet [type=submit]').click();
    await page.locator(".rh-hero").getByText("160 kg").waitFor();
    for (const key of ["plan","stock","purchasing","batches","trace"]) {
      await tab(page, key);
      await fits(page, key);
    }
    await shot(page, "trace-" + width);
    await page.locator("#rhQuery").fill("Missing ".repeat(12));
    await page.locator('[data-act=rh-search]').click();
    await page.getByText("No matching batches.", {exact:false}).waitFor();
    await fits(page, "clear long search");
    await page.locator('[data-act=rh-clear]').click();
    await page.waitForFunction(() => document.activeElement?.id === "rhQuery" && !document.activeElement.value);
    await page.locator(".rh-title [data-act=rh-log]").click();
    await page.locator("#sheet [name=greenGrams]").waitFor();
    await fits(page, "log a batch");
    await page.keyboard.press("Escape");
    await page.locator("#scrim").waitFor({state:"hidden"});
    assert.deepEqual(errors, []);
  });
}

test("Planning a roast carries the selected lot and charge forward without recording a yield or deducting stock", async t => {
  const before = await api();
  if (!before.settings.chargeGrams) {
    await api({ action:"settings", requestId:crypto.randomUUID(), ifVersion:before.settings.version, chargeGrams:11400, yieldGrams:9600 });
  }
  const {page,errors} = await visit(t, 390, 844, "dark");
  const writes = [];
  page.on("request", r => { if (r.url() === worker.base + hub && r.method() === "POST") writes.push(r.method()); });
  const lot = before.lots.find(l => l.code === "ET-202");
  await page.locator('.rh-demand-row[data-id="rocko"]').click();
  await page.locator('#sheet [data-sheet=prepare]').click();
  await page.locator('#sheet [name=lotId]').waitFor();
  assert.equal(await page.locator('#sheet [name=lotId]').inputValue(), lot.id, "keep the selected coffee when planning");
  await page.keyboard.press("Escape");
  await page.locator('.rh-title [data-act="rh-prepare"]').click();
  const form = page.locator("#sheet form");
  assert.equal(await form.locator('[name="lotId"]').inputValue(), "", "a choice of lots requires an explicit selection");
  await form.locator('[name="lotId"]').selectOption(lot.id);
  await form.locator('[name="greenGrams"]').fill("5.7");
  await form.locator(".rh-calculation").getByText("4.8 kg").waitFor();
  await form.locator(".rh-calculation").getByText("19.2 kg").waitFor();
  await fits(page, "batch planner");
  await form.locator('button[type="submit"]').click();
  await form.getByRole("heading", {name:"Log a batch"}).waitFor();
  assert.equal(await form.locator('[name="lotId"]').inputValue(),lot.id);
  assert.equal(await form.locator('[name="greenGrams"]').inputValue(),"5.7");
  assert.equal(await form.locator('[name="roastedGrams"]').inputValue(),"");
  assert.equal(await form.locator('[name="status"]').inputValue(),"held");
  await form.locator('[name="roastedGrams"]').fill("4.8");
  await form.locator('[name="greenGrams"]').fill("61");
  await form.locator(".rh-calculation").getByText("Enter up to 60 kg", {exact:false}).waitFor();
  assert.equal(await form.locator(".rh-calculation dd").first().innerText(), "—");
  await form.locator('[name="greenGrams"]').fill("3");
  await form.locator(".rh-calculation").getByText("Roasted weight must", {exact:false}).waitFor();
  await form.locator('[name="greenGrams"]').fill("5.7");
  await form.locator(".rh-calculation").getByText("84.2%").waitFor();
  await page.keyboard.press("Escape");
  await tab(page,"purchasing");
  await page.locator('.rh-card [data-id="decaf"]').filter({hasText:"10.8 kg short"}).waitFor();
  await fits(page, "purchase review");
  await shot(page, "purchase-review");
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
});

test("Find batches by lot keeps the selected coffee when another lot has the same code", async t => {
  const code = "IMPORT-42";
  for (const [coffee, supplier] of [["rocko", "First Farm"], ["decaf", "Second Farm"]]) {
    const lotId = crypto.randomUUID();
    await api({ action: "lot", requestId: lotId, coffee, code, supplier, grams: 12000 });
    await api({ action: "batch", requestId: crypto.randomUUID(), lotId, ifVersion: 1, greenGrams: 8000,
      roastedGrams: 6500, status: "held", note: "Control roast" });
  }
  const { page, errors } = await visit(t, 390, 844, "light");
  await tab(page, "stock");
  await page.locator(".rh-lots button").filter({ hasText: "First Farm" }).click();
  await page.getByRole("button", { name: "Find batches by lot" }).click();
  await page.locator(".rh-history").filter({ hasText: "First Farm" }).waitFor();
  assert.equal(await page.locator(".rh-history").count(), 1);
  await fits(page, "exact lot trace");
  await tab(page, "batches");
  await page.fill("#rhQuery", code);
  await page.locator("#rhQuery").press("Enter");
  await page.getByRole("button", { name: /Clear “IMPORT-42”/ }).waitFor();
  assert.equal(await page.locator(".rh-history").count(), 1);
  await page.getByRole("button", { name: "Clear lot" }).click();
  await page.locator(".rh-history").nth(1).waitFor();
  assert.equal(await page.locator("#rhQuery").inputValue(), code);
  assert.deepEqual(errors, []);
});

test("Stock and batch drafts stay with the selected coffee or lot through a delayed save and a lost reply", async t => {
  const {page,errors} = await visit(t, 390, 844, "light");
  const lots = (await api()).lots;
  const [first, second] = ["ET-202", "CO-012"].map(code => lots.find(l => l.code === code).id);
  const form = page.locator("#sheet .rh-form");
  const field = name => form.locator('[name="' + name + '"]');
  await page.locator(".rh-title [data-act=rh-log]").click();
  await field("lotId").selectOption(first);
  await field("greenGrams").fill("3");
  await field("roastedGrams").fill("2.54");
  await field("status").selectOption("released");
  await field("note").fill("ET-202 release only");
  await field("lotId").selectOption(second);
  assert.equal(await field("roastedGrams").inputValue(),"");
  assert.equal(await field("status").inputValue(),"held");
  assert.equal(await field("note").inputValue(),"");
  await field("lotId").selectOption(first);
  assert.equal(await field("roastedGrams").inputValue(),"2.54");
  assert.equal(await field("status").inputValue(),"released");
  assert.equal(await field("note").inputValue(),"ET-202 release only");
  await page.keyboard.press("Escape");
  await tab(page,"purchasing");
  await page.locator(".rh-title [data-act=rh-count]").click();
  await field("coffee").selectOption("rocko");
  await field("grams").fill("3.005");
  await field("coffee").selectOption("decaf");
  assert.equal(await field("grams").inputValue(),"");
  await field("coffee").selectOption("rocko");
  assert.equal(await field("grams").inputValue(),"3.005");
  const posts = [], pause = Promise.withResolvers();
  await page.route("**"+hub,async route => {
    if (route.request().method() !== "POST") return route.continue();
    posts.push(route.request().postDataJSON());
    if (posts.length > 1) return route.continue();
    await route.fetch();
    await pause.promise;
    await route.abort("failed");
  });
  const submit = form.locator('button[type="submit"]');
  try {
    await submit.click();
    await form.locator('select[name="coffee"]:disabled').waitFor();
    assert.equal(await field("grams").isDisabled(),true);
    assert.equal(await submit.isDisabled(),true);
  } finally { pause.resolve(); }
  await form.getByRole("alert").waitFor();
  const stock = async () => (await api()).rows.find(r => r.coffee === "rocko");
  const saved = await stock();
  assert.equal(saved.stockGrams,3005);
  assert.equal(await field("grams").inputValue(),"3.005");
  await submit.click();
  await form.waitFor({state:"detached"});
  assert.equal(posts.length,2);
  assert.deepEqual(posts[1],posts[0]);
  assert.equal((await stock()).stockVersion,saved.stockVersion);
  assert.deepEqual(errors,[]);
});

test("Admin search opens exact read-only Roastery details on mobile and desktop", { timeout: 60000 }, async t => {
  const lotId = crypto.randomUUID();
  await api({ action: "lot", requestId: lotId, coffee: "brazil", code: "ALT-123", supplier: "Summer Hill", grams: 12000 });
  await api({ action: "batch", requestId: crypto.randomUUID(), lotId, ifVersion: 1, greenGrams: 8000,
    roastedGrams: 7000, status: "held", note: "Keep on hold" });
  const plan = await api();
  const batch = plan.batches.find(b => b.lotId === lotId);
  const title = plan.rows.find(r => r.coffee === "brazil").title;
  for (const [width, height, theme] of [[390,844,"dark"], [1440,900,"light"]]) {
    const { page, errors } = await visit(t, width, height, theme);
    page.setDefaultTimeout(7500);
    const posts = [];
    page.on("request", request => {
      if (request.url().includes(hub) && request.method() === "POST") posts.push(request.url());
    });
    for (const [q, heading, target] of [
      ["batch " + batch.code, "Batch " + batch.code, "batch=" + batch.code],
      ["lot ALT-123", "Green lot ALT-123", "lot=" + lotId],
      ["coffee:brazil", title, "coffee=brazil"],
    ]) {
      await page.getByRole("button", {name:"Search Admin", exact:true}).click();
      await page.fill("#adminPageQuery", q);
      const results = page.locator("#adminPageResults");
      await results.getByRole("button").filter({ hasText: heading.replace("Green lot", "Lot") }).first().click();
      await page.locator('[data-search="open"][href="#roasting?' + target + '"]:visible').click();
      await page.locator("#sheetTitle").filter({ hasText: heading }).waitFor();
      assert.equal(new URL(page.url()).hash, "#roasting?" + target);
      await fits(page, heading + " " + width);
      await page.keyboard.press("Escape");
      await page.locator("#scrim").waitFor({ state: "hidden" });
    }
    assert.deepEqual(posts, []);
    assert.deepEqual(errors, []);
  }
});
