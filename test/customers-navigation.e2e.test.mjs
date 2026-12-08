import assert from "node:assert/strict";
import {test} from "node:test";
import {chromium} from "playwright";
import {admin, openLocalBrowser, startEditorFixture} from "./editor-integration-fixture.mjs";

const daily = ["Today", "Directory", "Follow-ups"];
const groups = {
  Campaigns: [["Segments", "#crm/segments"], ["Drafts", "#crm/drafts"], ["Messages", "#crm/messages"]],
  Tools: [["Customer activity", "#crm/activity"], ["Data health", "#crm/health"], ["Customer settings", "#settings/crm"]],
};

test("Customers navigation keeps daily work accessible on phones and moves into the Admin sidebar on desktop", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  async function setFeature(id, enabled) {
    const response = await fixture.request(admin, "/api/admin/crm/features/" + id, "PUT", {enabled}, fixture.cookie);
    assert.equal(response.status, 200, id);
  }
  for (const id of ["workspace", "overview", "customers", "followups", "sources.wholesale", "segments", "drafts", "messages", "activity"]) {
    await setFeature(id, true);
  }
  const db = await fixture.runtime.getD1Database("DB");
  const now = Date.now();
  const yesterday = new Intl.DateTimeFormat("en-CA", {timeZone:"Europe/London", year:"numeric", month:"2-digit", day:"2-digit"}).format(now - 86_400_000);
  const order = {customerId:"market-hall", status:"New", preview:false, createdAt:now, dispatchDate:yesterday, standing:{every:1}};
  await db.batch([
    db.prepare("UPDATE crm_sources SET generation=1,active_generation=1,last_sync_at=? WHERE id='wholesale'").bind(now),
    db.prepare("INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,status,order_count,orders_json) VALUES('wholesale',1,'market-hall','Market Hall Coffee','market hall coffee','active',1,'[]')"),
    db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order','WS-NAVIGATION',?,1,?)").bind(JSON.stringify(order), now),
  ]);
  const context = await openLocalBrowser(fixture, browser, {width:320, height:844}, true);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(admin + "/#crm");
  const main = page.getByRole("main");
  const primary = main.getByRole("navigation", {name:"Customer sections", exact:true});
  const menu = page.getByRole("button", {name:"Customer menu", exact:true});
  const dialog = page.getByRole("dialog", {name:"Customer menu", exact:true});
  const sidebar = page.locator("#sideNav");
  const desktop = sidebar.getByRole("navigation", {name:"Customer sections", exact:true});
  const readDailyNavigation = nav => nav.evaluate(element => {
    const links = [...element.querySelectorAll(":scope > a[href]")];
    const bounds = links.map(link => link.getBoundingClientRect());
    return {
      labels: links.map(link => link.textContent),
      allVisible: links.every((link, i) => getComputedStyle(link).visibility === "visible" && bounds[i].width > 0 && bounds[i].height > 0),
      singleRow: bounds.every(rect => Math.abs(rect.top - bounds[0].top) < 1 && rect.height >= 44),
    };
  });
  const attention = main.getByRole("heading", {name:/Needs attention/i});
  const overview = main.getByRole("heading", {name:"Customer overview", exact:true});
  await main.getByText("Market Hall Coffee", {exact:true}).waitFor();
  assert.ok(await attention.isVisible());
  assert.ok(await overview.isVisible());
  const overviewHandle = await overview.elementHandle();
  assert.ok(await attention.evaluate((heading, following) =>
    Boolean(heading.compareDocumentPosition(following) & Node.DOCUMENT_POSITION_FOLLOWING), overviewHandle));
  await overviewHandle.dispose();
  const profiles = main.locator(".crm-number").filter({has:page.getByRole("link",{name:/Browse .* customer profiles/})});
  await profiles.click({position:{x:10,y:10}});
  await page.waitForURL("**/#crm/customers");
  await main.getByRole("searchbox", {name:"Search customers", exact:true}).waitFor();
  await page.goBack();
  await overview.waitFor();

  for (const width of [320, 390, 768, 1023]) {
    await page.setViewportSize({width, height:844});
    const {labels, allVisible, singleRow} = await readDailyNavigation(primary);
    assert.deepEqual(labels, daily, "daily links at " + width);
    assert.ok(allVisible && singleRow, "daily links fit one accessible row at " + width);
    await menu.waitFor();
    assert.equal(await sidebar.isVisible(), false);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "overflow at " + width);
  }

  await page.setViewportSize({width:390, height:844});
  await menu.focus();
  await menu.press("Enter");
  await dialog.waitFor();
  assert.ok(await dialog.evaluate(el => el.contains(document.activeElement)));
  for (const [group, destinations] of Object.entries(groups)) {
    assert.ok(await dialog.getByText(group, {exact:true}).isVisible());
    for (const [name, href] of destinations) {
      assert.equal(await dialog.getByRole("link", {name, exact:true}).getAttribute("href"), href);
    }
  }
  assert.equal(await dialog.getByRole("link").count(), 6);
  await page.keyboard.press("Escape");
  await dialog.waitFor({state:"hidden"});
  assert.ok(await menu.evaluate(button => document.activeElement === button));
  await menu.click();
  await dialog.getByRole("link", {name:"Data health", exact:true}).click();
  await page.waitForURL("**/#crm/health");
  await dialog.waitFor({state:"hidden"});
  await main.getByRole("heading", {name:"Data health", exact:true}).first().waitFor();
  await page.goBack();
  await main.getByText("Market Hall Coffee", {exact:true}).waitFor();
  assert.equal(new URL(page.url()).hash, "#crm");

  await menu.click();
  await page.setViewportSize({width:1024, height:844});
  await dialog.waitFor({state:"hidden"});
  assert.equal(await menu.isVisible(), false);
  assert.equal(await primary.isVisible(), false);
  assert.ok(await sidebar.getByRole("button", {name:"Customers", exact:true}).isVisible());
  const desktopDaily = await readDailyNavigation(desktop);
  assert.deepEqual(desktopDaily.labels, daily);
  assert.ok(desktopDaily.allVisible);
  const customerButton = sidebar.getByRole("button", {name:"Customers", exact:true});
  await customerButton.click();
  assert.equal(await customerButton.getAttribute("aria-expanded"), "false");
  assert.equal(await desktop.isVisible(), false);
  await customerButton.click();
  assert.deepEqual((await readDailyNavigation(desktop)).labels, daily);
  const campaigns = desktop.getByText("Campaigns", {exact:true});
  await campaigns.click();
  await desktop.getByRole("link", {name:"Segments", exact:true}).click();
  await page.waitForURL("**/#crm/segments");
  await desktop.locator('a[href="#crm/segments"][aria-current="page"]').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await setFeature("followups", false);
  await setFeature("drafts", false);
  await page.goto(admin + "/#crm");
  await page.reload();
  await overview.waitFor();
  const enabledDaily = ["Today", "Directory"];
  assert.deepEqual((await readDailyNavigation(desktop)).labels, enabledDaily);
  await page.setViewportSize({width:390, height:844});
  assert.deepEqual((await readDailyNavigation(primary)).labels, enabledDaily);
  await menu.click();
  assert.equal(await dialog.getByRole("link", {name:"Drafts", exact:true}).count(), 0);
  assert.ok(await dialog.getByRole("link", {name:"Segments", exact:true}).isVisible());
});

test("Customer directory recovers a search and keeps keyboard focus with held pagination", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  for (const key of ["workspace","customers","sources.wholesale"]) {
    assert.equal((await fixture.request(admin, "/api/admin/crm/features/"+key, "PUT", {enabled:true}, fixture.cookie)).status, 200);
  }
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, {width:390,height:844}, true);
  const page = await context.newPage(), held = Promise.withResolvers(), release = Promise.withResolvers();
  page.setDefaultTimeout(5000);
  let fail = true;
  const account = name => ({id:"wholesale:"+name.toLowerCase(), name, source:"wholesale",status:"active"});
  await page.route(url => url.pathname === "/api/admin/crm/customers", async route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.has("q")) return route.fulfill({ json:{customers:[], nextCursor:null} });
    if (!params.has("cursor")) return route.fulfill({ json:{customers:[account("First")], nextCursor:"page-two"} });
    if (fail) return route.fulfill({status:503,json:{message:"Directory unavailable"}});
    held.resolve();
    await release.promise;
    return route.fulfill({json:{customers:[account("Second")],nextCursor:null}});
  });
  try {
    await page.goto(admin + "/#crm/customers?source=wholesale");
    const search = page.getByRole("searchbox", {name:"Search customers"});
    await page.getByRole("link", {name:/First/}).waitFor();
    const whileTyping = await search.evaluate(input => {
      input.focus();
      input.value = "nonexistent";
      input.dispatchEvent(new Event("input", {bubbles:true}));
      const directory = input.closest(".crm-directory");
      return {
        rows: directory.querySelectorAll(".crm-directory-row").length,
        busy: directory.querySelector(".crm-directory-list").getAttribute("aria-busy"),
        status: directory.querySelector(".crm-directory-heading [role=status]").textContent,
      };
    });
    assert.deepEqual(whileTyping, {rows:0,busy:"true",status:"Finding customers…"});
    const clear = page.getByRole("button", {name:"Clear search",exact:true});
    await clear.waitFor();
    await clear.click();
    await page.getByRole("link", {name:/First/}).waitFor();
    assert.ok(await search.evaluate(el => el === document.activeElement));
    assert.equal(await page.getByRole("group",{name:"Source"}).getByRole("button", {name:"Wholesale",exact:true}).getAttribute("aria-pressed"),"true");
    const load = page.getByRole("button", {name:"Load more customers"}), retry = page.getByRole("button", {name:"Try again"});
    await load.press("Enter");
    await retry.waitFor();
    assert.ok(await retry.evaluate(el => el === document.activeElement));
    fail = false;
    await retry.press("Enter");
    await held.promise;
    await search.focus();
    release.resolve();
    await page.getByRole("link", {name:/Second/}).waitFor();
    assert.ok(await search.evaluate(el => el === document.activeElement));
  } finally { release.resolve(); await context.close(); }
});

test("Follow-ups keeps the selected type and status when reviewing an account and returning", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  for (const key of ["workspace", "overview", "customers", "followups", "sources.wholesale", "account.people", "account.access"]) {
    assert.equal((await fixture.request(admin, "/api/admin/crm/features/" + key, "PUT", {enabled:true}, fixture.cookie)).status, 200, key);
  }
  const db = await fixture.runtime.getD1Database("DB");
  const now = Date.now();
  const yesterday = new Intl.DateTimeFormat("en-CA", {timeZone:"Europe/London", year:"numeric", month:"2-digit", day:"2-digit"}).format(now - 86_400_000);
  const standing = {customerId:"market-hall", status:"New", preview:false, createdAt:now, dispatchDate:yesterday, standing:{every:1}};
  await db.batch([
    db.prepare("UPDATE crm_sources SET generation=1,active_generation=1,last_sync_at=? WHERE id='wholesale'").bind(now),
    db.prepare("INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,status,order_count,orders_json) VALUES('wholesale',1,'market-hall','Market Hall Coffee','market hall coffee','active',1,'[]')"),
    db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order','WS-FOLLOWUPS',?,1,?)").bind(JSON.stringify(standing), now),
    db.prepare("INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by,paid) VALUES('INV-FOLLOWUPS','WS-FOLLOWUPS','market-hall','fixture',?,?,'fixture',0)").bind(JSON.stringify({dueDate:yesterday,totals:{grossPence:1200}}), now),
    ...Array.from({length:9}, (_, index) => {
      const id = "application-" + index;
      return [
        db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer',?,?,1,?)").bind(id, JSON.stringify({business:"Applicant " + index}), now),
        db.prepare("INSERT INTO wholesale_accounts(id,customer_id,username,password_hash,password_salt,approval_status,created_at,updated_at) VALUES(?,?,?,'unused-hash','unused-salt','pending',?,?)").bind(id, id, id, now, now),
      ];
    }).flat(),
  ]);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());

  for (const [width, height] of [[390, 844], [1440, 980]]) {
    const context = await openLocalBrowser(fixture, browser, {width, height}, true, {hasTouch:width===390});
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(admin + "/#crm");
      const main = page.getByRole("main");
      const navigation = page.getByRole("navigation", {name:"Customer sections", exact:true});
      await navigation.getByRole("link", {name:"Follow-ups", exact:true}).click();
      const type = main.getByRole("combobox", {name:"Type", exact:true});
      const status = main.getByRole("combobox", {name:"Status", exact:true});
      const invoice = main.getByRole("link", {name:/Market Hall Coffee.*Invoice payment overdue/});
      const standingOrder = main.getByRole("link", {name:/Market Hall Coffee.*Standing order needs review/});
      const pending = main.getByRole("link", {name:"All pending applications", exact:true});
      await standingOrder.waitFor();
      await pending.waitFor();
      await type.selectOption("access");
      await status.selectOption("held");
      assert.equal(await pending.isVisible(), false);
      await status.selectOption("ready");
      assert.ok(await pending.isVisible());
      await type.selectOption("billing");
      assert.equal(await pending.isVisible(), false);
      await status.selectOption("ready");
      await invoice.click();
      if (width===390) {
        await main.getByRole("link", {name:"‹ Follow-ups", exact:true}).click();
      } else {
        await main.getByRole("link", {name:"‹ Follow-ups", exact:true}).waitFor();
        await page.goBack();
      }
      await invoice.waitFor();
      assert.equal(await type.inputValue(), "billing", "follow-up type at width " + width);
      assert.equal(await status.inputValue(), "ready", "follow-up status at width " + width);
      assert.equal(await standingOrder.count(), 0);
      assert.equal(new URL(page.url()).hash, "#crm/followups?status=ready&category=billing");
    } finally {
      await context.close();
    }
  }
});

const segmentsEndpoint = "/api/admin/crm/segments";

async function enableCampaignSegments(fixture) {
  for (const key of ["workspace", "overview", "segments", "sources.wholesale"]) {
    assert.equal((await fixture.request(admin, "/api/admin/crm/features/" + key, "PUT", {enabled:true}, fixture.cookie)).status, 200, key);
  }
}

async function openCampaignSegments(page, phone = false) {
  page.setDefaultTimeout(5000);
  await page.goto(admin + "/#crm");
  const main = page.getByRole("main");
  await main.getByRole("heading", {name:"Customer overview", exact:true}).waitFor();
  const navigation = phone
    ? page.getByRole("dialog", {name:"Customer menu", exact:true})
    : page.locator("#sideNav").getByRole("navigation", {name:"Customer sections", exact:true});
  if (phone) await page.getByRole("button", {name:"Customer menu", exact:true}).click();
  else await navigation.getByText("Campaigns", {exact:true}).click();
  await navigation.getByRole("link", {name:"Segments", exact:true}).click();
  return main;
}

test("Campaign segments preserve edits made while saving an audience", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  await enableCampaignSegments(fixture);
  const existingName = "Existing audience";
  const existing = await fixture.request(admin, segmentsEndpoint, "POST",
    {name:existingName, source:"all", rule:"customers"}, fixture.cookie);
  assert.equal(existing.status, 201);
  const db = await fixture.runtime.getD1Database("DB");
  const now = Date.now();
  await db.batch([
    db.prepare("UPDATE crm_sources SET generation=1,active_generation=1,last_sync_at=? WHERE id='wholesale'").bind(now),
    db.prepare("INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,status,order_count,outstanding_pence,orders_json) VALUES('wholesale',1,'first','First','first','active',1,1200,'[]'),('wholesale',1,'second','Second','second','active',2,800,'[]'),('wholesale',1,'third','Third','third','active',0,0,'[]')"),
  ]);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());

  for (const [device, width, height] of [["Phone", 390, 844], ["Desktop", 1440, 980]]) {
    await t.test(device, {timeout:20000}, async () => {
      const context = await openLocalBrowser(fixture, browser, {width, height}, true, {hasTouch:device === "Phone"});
      const page = await context.newPage();
      const releasePost = Promise.withResolvers(), releaseRefresh = Promise.withResolvers();
      const releaseRetry = Promise.withResolvers();
      const posted = [];
      let refreshReads;
      let nextRead;
      await page.route(url => url.pathname === segmentsEndpoint, async route => {
        if (route.request().method() === "POST") {
          const {name, source, rule} = route.request().postDataJSON();
          posted.push({name, source, rule});
          if (posted.length === 1) return route.fulfill({status:400, json:{message:"Check the segment fields."}});
          if (posted.length === 2) await releasePost.promise;
        } else if (refreshReads !== undefined) {
          refreshReads++;
          const read = nextRead;
          nextRead = undefined;
          if (read) {
            await read.release.promise;
            if (read.fail) return route.fulfill({status:503, json:{message:"Segment service unavailable"}});
          }
        }
        return route.fallback();
      });

      try {
        const main = await openCampaignSegments(page, device === "Phone");
        const name = main.getByRole("textbox", {name:"Name", exact:true});
        const source = main.getByRole("combobox", {name:"Source", exact:true});
        const rule = main.getByRole("combobox", {name:"Customers who match", exact:true});
        const save = main.getByRole("button", {name:"Save segment", exact:true});
        const saving = main.getByRole("status").filter({hasText:"Saving segment…"});
        const savedAudience = label => main.getByRole("list", {name:"Saved segments", exact:true})
          .getByRole("listitem").filter({has:page.getByText(label, {exact:true})});
        const first = {name:device + " balance reminders", source:"wholesale", rule:"outstanding"};
        const next = {...first, name:device + " next reminders",
          ...(device === "Phone" ? {source:"all", rule:"never_ordered"} : {})};
        const saved = main.getByRole("status").filter({hasText:"Segment “" + first.name + "” saved. Your current changes are unsaved."});
        const storedAudiences = async () => (await db.prepare("SELECT name,source,rule FROM crm_segments WHERE name LIKE ? ORDER BY name")
          .bind(device + " %").all()).results;

        await name.fill(first.name);
        await source.selectOption(first.source);
        await rule.selectOption(first.rule);
        await save.click();
        await main.getByRole("alert").filter({hasText:"Check the segment fields."}).waitFor();
        assert.deepEqual(await storedAudiences(), []);
        assert.equal(await name.inputValue(), first.name);
        assert.equal(await source.inputValue(), first.source);
        assert.equal(await rule.inputValue(), first.rule);
        assert.ok(await save.isEnabled());

        const post = page.waitForRequest(request => new URL(request.url()).pathname === segmentsEndpoint && request.method() === "POST");
        await save.click();
        await saving.waitFor();
        await post;
        assert.deepEqual(posted, [first, first]);
        assert.ok(await save.isDisabled());
        await source.selectOption(next.source);
        await rule.selectOption(next.rule);
        await name.fill(next.name);
        await name.press("Enter");
        assert.deepEqual(await storedAudiences(), []);

        // Navigation can issue more than one read before any save is submitted.
        refreshReads = 0;
        nextRead = {release:releaseRefresh, fail:device === "Desktop"};
        const refresh = page.waitForRequest(request => new URL(request.url()).pathname === segmentsEndpoint && request.method() === "GET");
        releasePost.resolve();
        await refresh;
        assert.deepEqual(await storedAudiences(), [first]);
        assert.equal(await name.inputValue(), next.name, "the POST must preserve edits typed while the save was pending");
        assert.equal(await source.inputValue(), next.source);
        assert.equal(await rule.inputValue(), next.rule);
        assert.ok(await name.evaluate(el => el === document.activeElement));
        assert.ok(await save.isDisabled());

        releaseRefresh.resolve();
        const existingRow = savedAudience(existingName);
        const existingConfirmation = existingRow.getByRole("button", {name:"Remove segment", exact:true});
        if (device === "Desktop") {
          await main.getByRole("alert").filter({hasText:"Couldn’t refresh the saved segments."}).waitFor();
          assert.ok(await saved.isVisible());
          const retry = main.getByRole("button", {name:"Refresh saved segments", exact:true});
          nextRead = {release:releaseRetry};
          const retried = page.waitForRequest(request => new URL(request.url()).pathname === segmentsEndpoint && request.method() === "GET");
          await retry.press("Enter");
          await retried;
          assert.ok(await save.isDisabled());
          await existingRow.getByText("Remove", {exact:true}).press("Enter");
          await existingConfirmation.focus();
          releaseRetry.resolve();
        }
        await saved.waitFor();
        const firstRow = savedAudience(first.name);
        await firstRow.waitFor();
        assert.ok(await firstRow.getByText("2", {exact:true}).isVisible());
        assert.equal(await name.inputValue(), next.name);
        assert.equal(await source.inputValue(), next.source);
        assert.equal(await rule.inputValue(), next.rule);
        const retainedFocus = device === "Desktop" ? existingConfirmation : name;
        assert.ok(await retainedFocus.isVisible());
        assert.ok(await retainedFocus.evaluate(el => el === document.activeElement));
        assert.ok(await save.isEnabled());
        assert.deepEqual(posted, [first, first], "refreshing the list must not resubmit the segment");
        assert.equal(refreshReads, device === "Desktop" ? 2 : 1);

        refreshReads = 0;
        await name.press("Enter");
        const nextRow = savedAudience(next.name);
        await nextRow.waitFor();
        assert.ok(await nextRow.getByText(device === "Phone" ? "1" : "2", {exact:true}).isVisible());
        assert.equal(refreshReads, 1, "the next confirmed save refreshes the list once");
        assert.deepEqual(posted, [first, first, next]);
        assert.deepEqual(await storedAudiences(), [first, next]);
        assert.equal(await name.inputValue(), "");
        assert.equal(await source.inputValue(), "all");
        assert.equal(await rule.inputValue(), "customers");
      } finally {
        releasePost.resolve();
        releaseRefresh.resolve();
        releaseRetry.resolve();
        await context.close();
      }
    });
  }
});

test("Removing a saved campaign segment preserves draft focus and restores focus from a removed row", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  await enableCampaignSegments(fixture);
  const create = async name => {
    const response = await fixture.request(admin, segmentsEndpoint, "POST", {name, source:"wholesale", rule:"customers"}, fixture.cookie);
    assert.equal(response.status, 201);
    return (await response.json()).id;
  };
  const remaining = await create("Regulars");
  const removed = await create("Local cafés");
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, {width:1440, height:980}, true);
  const page = await context.newPage();
  const releaseDelete = Promise.withResolvers();
  await page.route(url => url.pathname === segmentsEndpoint + "/" + removed, async route => {
    await releaseDelete.promise;
    return route.fallback();
  });

  try {
    const main = await openCampaignSegments(page);
    const list = main.getByRole("list", {name:"Saved segments", exact:true});
    const item = label => list.getByRole("listitem").filter({has:page.getByText(label, {exact:true})});
    const confirmRemove = async row => {
      await row.getByText("Remove", {exact:true}).press("Enter");
      await row.getByRole("button", {name:"Remove segment", exact:true}).press("Enter");
    };
    const ids = async () => (await (await fixture.request(admin, segmentsEndpoint, "GET", undefined, fixture.cookie)).json())
      .segments.filter(segment => !segment.system).map(segment => segment.id);
    const cafes = item("Local cafés");
    const regulars = item("Regulars");

    const deleting = page.waitForRequest(request => new URL(request.url()).pathname === segmentsEndpoint + "/" + removed && request.method() === "DELETE");
    await confirmRemove(cafes);
    await deleting;
    const name = main.getByRole("textbox", {name:"Name", exact:true});
    const source = main.getByRole("combobox", {name:"Source", exact:true});
    const rule = main.getByRole("combobox", {name:"Customers who match", exact:true});
    await name.fill("Unsent audience");
    await source.selectOption("wholesale");
    await rule.selectOption("outstanding");
    await rule.focus();
    assert.deepEqual(new Set(await ids()), new Set([removed, remaining]));

    releaseDelete.resolve();
    await cafes.waitFor({state:"hidden"});
    assert.deepEqual(await ids(), [remaining]);
    assert.equal(await name.inputValue(), "Unsent audience");
    assert.equal(await source.inputValue(), "wholesale");
    assert.equal(await rule.inputValue(), "outstanding");
    assert.ok(await rule.evaluate(el => el === document.activeElement), "deletion must keep focus where the user moved it");

    await confirmRemove(regulars);
    await regulars.waitFor({state:"hidden"});
    assert.deepEqual(await ids(), []);
    const preceding = item("Outstanding balance");
    assert.ok(await preceding.evaluate(el => el === document.activeElement), "a neighboring audience receives focus when the focused row is removed");
  } finally {
    releaseDelete.resolve();
    await context.close();
  }
});

test("Retrying a campaign segment whose save response was lost records one audience and one audit event", async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  await enableCampaignSegments(fixture);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, {width:1440, height:980}, true);
  const page = await context.newPage();
  const db = await fixture.runtime.getD1Database("DB");
  const releaseFirstPost = Promise.withResolvers();
  const posted = [];
  const lostStatuses = [];
  const storedAudiences = async () => (await db.prepare("SELECT name,source,rule FROM crm_segments ORDER BY name,source,rule").all()).results;
  const auditCount = async () => (await db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE kind='crm' AND text='Saved CRM segment'").first()).count;

  await page.route(url => url.pathname === segmentsEndpoint, async route => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    const attempt = posted.push(request.postDataJSON());
    if (attempt === 2) return route.fulfill({status:429, json:{message:"Segment service is busy."}});
    if (attempt === 1) await releaseFirstPost.promise;
    if (attempt === 1 || attempt === 5) {
      // Commit the real Worker write before simulating the browser losing the response.
      const response = await fixture.runtime.dispatchFetch(request.url(), {
        method:"POST", headers:await request.allHeaders(), body:request.postDataBuffer(),
      });
      lostStatuses.push(response.status);
      await response.arrayBuffer();
      return route.abort("connectionreset");
    }
    return route.fallback();
  });

  try {
    const main = await openCampaignSegments(page);
    const name = main.getByRole("textbox", {name:"Name", exact:true});
    const source = main.getByRole("combobox", {name:"Source", exact:true});
    const rule = main.getByRole("combobox", {name:"Customers who match", exact:true});
    const save = main.getByRole("button", {name:"Save segment", exact:true});
    const alert = main.getByRole("alert");
    const saved = main.getByRole("status").filter({hasText:"Segment saved."});
    const ready = save.and(page.locator(':enabled:not([aria-disabled="true"])'));
    const saveHasFocus = () => save.evaluate(button => button === document.activeElement);
    const audience = {name:"Lost acknowledgement", source:"wholesale", rule:"outstanding"};
    const original = {...audience, name:"Next audience"};
    const updated = {...original, rule:"never_ordered"};

    async function fill(values) {
      await name.fill(values.name);
      await source.selectOption(values.source);
      await rule.selectOption(values.rule);
    }

    async function waitForSaved() {
      await saved.waitFor();
      await ready.waitFor();
    }

    await fill(audience);
    await save.focus();
    const firstPost = page.waitForRequest(request => new URL(request.url()).pathname === segmentsEndpoint && request.method() === "POST");
    await page.keyboard.press("Enter");
    await firstPost;
    assert.ok(await save.isDisabled());
    assert.ok(await saveHasFocus(), "the pending save must keep the keyboard on Save segment");
    await page.keyboard.press("Enter");
    assert.equal(posted.length, 1);
    releaseFirstPost.resolve();
    await alert.waitFor();
    assert.ok(await saveHasFocus(), "Enter must be able to retry after a lost response");
    assert.deepEqual(lostStatuses, [201]);
    assert.deepEqual(await storedAudiences(), [audience]);
    assert.equal(await auditCount(), 1);
    assert.equal(await name.inputValue(), audience.name);
    assert.equal(await source.inputValue(), audience.source);
    assert.equal(await rule.inputValue(), audience.rule);

    await page.keyboard.press("Enter");
    await alert.filter({hasText:"Segment service is busy."}).waitFor();
    assert.ok(await saveHasFocus(), "Enter must still be able to retry after rate limiting");
    assert.deepEqual(await storedAudiences(), [audience]);
    assert.equal(await auditCount(), 1);

    await page.keyboard.press("Enter");
    await waitForSaved();
    assert.ok(await saveHasFocus());
    assert.equal(posted.length, 3);
    assert.deepEqual(await storedAudiences(), [audience]);
    assert.equal(await auditCount(), 1);
    assert.deepEqual(posted.slice(1, 3), [posted[0], posted[0]]);
    assert.match(posted[0].requestId, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
    assert.equal(await name.inputValue(), "");

    await fill(audience);
    await save.click();
    await waitForSaved();
    assert.notEqual(posted[3].requestId, posted[0].requestId);
    assert.deepEqual({...audience, requestId:posted[3].requestId}, posted[3]);
    assert.deepEqual(await storedAudiences(), [audience, audience]);
    assert.equal(await auditCount(), 2);

    await fill(original);
    await save.click();
    await alert.waitFor();
    assert.deepEqual(lostStatuses, [201, 201]);
    assert.deepEqual(await storedAudiences(), [audience, audience, original]);
    assert.equal(await auditCount(), 3);

    await rule.selectOption(updated.rule);
    await save.click();
    await waitForSaved();
    assert.notEqual(posted[5].requestId, posted[4].requestId);
    assert.deepEqual({...updated, requestId:posted[5].requestId}, posted[5]);
    assert.deepEqual(await storedAudiences(), [audience, audience, updated, original]);
    assert.equal(await auditCount(), 4);
  } finally {
    releaseFirstPost.resolve();
    await context.close();
  }
});
