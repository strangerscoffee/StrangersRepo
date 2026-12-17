import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { admin, openLocalBrowser, startEditorFixture } from "./editor-integration-fixture.mjs";

let fixture, browser, alice, bob;
before(async () => {
  fixture = await startEditorFixture({ assetsDirectory: process.env.STRANGERS_TEST_ASSETS_DIRECTORY });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  async function member(name, username) {
    const response = await fixture.request(admin, "/api/admin/users", "POST",
      { name, username, role: "staff", password: "fixture-person-password" }, fixture.cookie);
    assert.equal(response.status, 200);
    return (await response.json()).user;
  }
  alice = await member("Fixture Alice", "fixture.alice");
  bob = await member("Fixture Bob", "fixture.bob");
});
after(async () => { await browser?.close(); await fixture?.stop(); });

for (const status of [200, 409]) {
  test(`a late People edit (HTTP ${status}) leaves another form and its draft alone`, async () => {
    const context = await openLocalBrowser(fixture, browser, { width: 1440, height: 900 }, true);
    const page = await context.newPage(), release = Promise.withResolvers(), seen = Promise.withResolvers();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.route(url => url.pathname === "/api/admin/users/" + alice.id, async route => {
        assert.equal(route.request().method(), "PATCH");
        assert.equal(route.request().postDataJSON().name, "Changed Fixture Alice");
        seen.resolve();
        await release.promise;
        await route.fulfill({ status, json: status === 200 ? { user: alice } : { message: "Fixture Alice’s change was refused" } });
      });
      await page.goto(admin + "/#people");
      const dialog = page.getByRole("dialog");
      const open = async person => {
        await page.locator(`[data-person="${person.id}"]`).click();
        await page.locator(`[data-act="edit"][data-id="${person.id}"]`).click();
        await dialog.getByRole("heading", { name: "Edit " + person.name }).waitFor();
      };
      await open(alice);
      await dialog.locator("#fName").fill("Changed Fixture Alice");
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await seen.promise;
      await page.keyboard.press("Escape");
      await open(bob);
      await dialog.locator("#fName").fill("Unsubmitted Fixture Bob draft");
      release.resolve();
      await page.locator("#toast", { hasText: status === 200 ? "Saved" : "Fixture Alice’s change was refused" }).waitFor();
      assert.equal(await dialog.getByRole("heading", { name: "Edit " + bob.name }).isVisible(), true);
      assert.equal(await dialog.locator("#fName").inputValue(), "Unsubmitted Fixture Bob draft");
      assert.equal(await dialog.locator("#fErr").textContent(), "");
      assert.deepEqual(errors, []);
    } finally { release.resolve(); await context.close(); }
  });
}

test("Settings access opens the latest requested account, not the slowest permission response", async () => {
  const context = await openLocalBrowser(fixture, browser, { width: 1440, height: 900 }, true);
  const page = await context.newPage(), release = Promise.withResolvers(), seen = Promise.withResolvers(), done = Promise.withResolvers();
  page.setDefaultTimeout(8000);
  try {
    await page.route(url => url.pathname === "/api/admin/users/" + alice.id + "/orders-access", async route => {
      seen.resolve();
      await release.promise;
      await route.fulfill({ json: { enabled: true, inherited: false, version: 1 } });
      done.resolve();
    });
    await page.route(url => url.pathname === "/api/admin/users/" + bob.id + "/orders-access",
      route => route.fulfill({ json: { enabled: false, inherited: false, version: 1 } }));
    await page.goto(admin + "/#settings/access");
    const open = person => page.locator(`[data-act="order-access"][data-id="${person.id}"]`);
    await open(alice).click();
    await seen.promise;
    await open(bob).click();
    const dialog = page.getByRole("dialog", { name: "Wholesale orders access" });
    await dialog.getByText(bob.name, { exact: true }).waitFor();
    release.resolve();
    await done.promise;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await dialog.getByText(bob.name, { exact: true }).count(), 1);
    assert.equal(await dialog.getByText(alice.name, { exact: true }).count(), 0);
    assert.equal(await dialog.getByRole("checkbox").isChecked(), false);
    await page.keyboard.press("Escape");
    assert.equal(await open(bob).evaluate(button => document.activeElement === button), true);
  } finally { release.resolve(); await context.close(); }
});

test("availability fields scroll between the title and actions on phone and desktop", async t => {
  const context = await openLocalBrowser(fixture, browser, {width:390,height:670}, true);
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(admin + "/#people");
  await page.locator(`[data-person="${alice.id}"]`).click();
  await page.getByRole("button",{name:"Edit sites and availability"}).click();
  const sheet = page.getByRole("dialog",{name:"Work sites and availability"});
  const fields = sheet.locator(".sheetform-body");
  for (const width of [390,1440]) {
    await page.setViewportSize({width,height:670});
    const save = sheet.getByRole("button",{name:"Save",exact:true});
    const start = await save.boundingBox();
    assert.ok(start.y + start.height <= 671 && start.y > 0);
    assert.ok(await fields.evaluate(element => {element.scrollTop = element.scrollHeight; return element.scrollTop > 0;}));
    const sunday = fields.getByRole("group",{name:"Sunday"}).getByRole("button",{name:"Times",exact:true});
    await sunday.click();
    assert.equal(await sunday.getAttribute("aria-pressed"),"true");
    assert.ok(await sheet.getByLabel("Sunday from").isVisible());
    assert.ok(Math.abs((await save.boundingBox()).y - start.y) <= 1);
    assert.ok((await sheet.getByRole("heading",{name:"Work sites and availability"}).boundingBox()).y >= 0);
    await fields.evaluate(element => {element.scrollTop = 0;});
  }
  await sheet.getByRole("button",{name:"Cancel"}).click();
  assert.equal(await sheet.count(),0);
});

for (const [width, height] of [[390, 844], [1440, 900]]) {
  for (const status of [200, 409]) {
    test(`a late availability save (HTTP ${status}) preserves another person's draft at ${width}px`, async () => {
      const context = await openLocalBrowser(fixture, browser, { width, height }, true, { hasTouch: width === 390 });
      const page = await context.newPage(), release = Promise.withResolvers(), seen = Promise.withResolvers();
      const [day, dayKey] = width === 390 ? ["Monday", "mon"] : ["Tuesday", "tue"];
      const errors = [];
      page.setDefaultTimeout(8000);
      page.on("pageerror", error => errors.push(error.message));
      try {
        await page.route(url => url.pathname === "/api/rota/people/" + alice.id, async route => {
          assert.equal(route.request().method(), "PUT");
          assert.equal(route.request().postDataJSON().pattern[dayKey], "off");
          seen.resolve();
          await release.promise;
          if (status === 200) await route.fallback();
          else await route.fulfill({ status, json: { message: "Fixture Alice’s availability could not be saved" } });
        });
        await page.goto(admin + "/#people");
        const dialog = page.getByRole("dialog", { name: "Work sites and availability" });
        const opener = page.getByRole("button", { name: "Edit sites and availability" });
        const open = async person => {
          await page.locator(`[data-person="${person.id}"]`).click();
          await page.getByRole("heading", { name: person.name, exact: true }).waitFor();
          await opener.focus();
          await opener.press("Enter");
          await dialog.getByText(person.name, { exact: true }).waitFor();
        };
        await open(alice);
        const unavailable = dialog.getByRole("group", { name: day }).getByRole("button", { name: "Can't work" });
        await unavailable.press("Enter");
        await dialog.getByRole("button", { name: "Save", exact: true }).press("Enter");
        await seen.promise;
        await page.keyboard.press("Shift+Tab");
        assert.equal(await dialog.getByRole("button", { name: "Cancel", exact: true })
          .evaluate(button => document.activeElement === button), true);
        await page.keyboard.press(width === 390 ? "Escape" : "Enter");
        assert.equal(await opener.evaluate(button => document.activeElement === button), true);
        if (width === 390) await page.getByRole("button", { name: "Back to people" }).click();
        await open(bob);
        await dialog.getByRole("group", { name: "Sunday" }).getByRole("button", { name: "Times", exact: true }).press("Enter");
        const from = dialog.getByLabel("Sunday from");
        await from.fill("09:15");
        await from.focus();
        release.resolve();
        const message = status === 200 ? "Saved" : "Fixture Alice’s availability could not be saved";
        await page.locator("#toast", { hasText: message }).waitFor();
        assert.equal(await dialog.getByText(bob.name, { exact: true }).isVisible(), true);
        assert.equal(await from.inputValue(), "09:15");
        assert.equal(await from.evaluate(input => document.activeElement === input), true);
        assert.equal(await dialog.locator("#fErr").textContent(), "");
        await page.keyboard.press("Escape");
        assert.equal(await opener.evaluate(button => document.activeElement === button), true);
        if (status === 200) {
          if (width === 390) await page.getByRole("button", { name: "Back to people" }).click();
          await open(alice);
          assert.equal(await unavailable.getAttribute("aria-pressed"), "true");
        }
        assert.deepEqual(errors, []);
      } finally { release.resolve(); await context.close(); }
    });
  }

  test(`availability prevents edits during a save and supports keyboard retry at ${width}px`, async () => {
    const context = await openLocalBrowser(fixture, browser, { width, height }, true, { hasTouch: width === 390 });
    const page = await context.newPage(), release = Promise.withResolvers(), seen = Promise.withResolvers();
    page.setDefaultTimeout(8000);
    try {
      await page.route(url => url.pathname === "/api/rota/people/" + bob.id, async route => {
        assert.equal(route.request().method(), "PUT");
        assert.deepEqual(route.request().postDataJSON().pattern.sun, { from: "09:15", to: "12:30" });
        seen.resolve();
        await release.promise;
        await route.fulfill({ status: 503, json: { message: "Availability is temporarily unavailable" } });
      }, { times: 1 });
      await page.goto(admin + "/#people");
      await page.locator(`[data-person="${bob.id}"]`).click();
      const opener = page.getByRole("button", { name: "Edit sites and availability" });
      await opener.focus();
      await opener.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Work sites and availability" });
      const sunday = dialog.getByRole("group", { name: "Sunday" });
      const from = dialog.getByLabel("Sunday from"), until = dialog.getByLabel("Sunday until");
      await sunday.getByRole("button", { name: "Times", exact: true }).press("Enter");
      await from.fill("09:15");
      await until.fill("12:30");
      const save = dialog.getByRole("button", { name: "Save", exact: true });
      const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
      await save.press("Enter");
      await seen.promise;
      assert.equal(await from.isDisabled(), true);
      assert.equal(await dialog.getByLabel("Primary site").isDisabled(), true);
      assert.equal(await sunday.getByRole("button", { name: "Can't work" }).isDisabled(), true);
      assert.equal(await save.isDisabled(), true);
      assert.equal(await cancel.isEnabled(), true);
      const heading = dialog.getByRole("heading", { name: "Work sites and availability" });
      assert.equal(await heading.evaluate(node => document.activeElement === node), true);
      await page.keyboard.press("Enter");
      assert.equal(await dialog.isVisible(), true, "a second Enter keeps the editor open");
      if (width === 1440) await page.keyboard.press("Shift+Tab");
      release.resolve();
      await dialog.getByRole("alert").getByText("Availability is temporarily unavailable").waitFor();
      assert.equal(await from.isEnabled(), true);
      assert.equal(await from.inputValue(), "09:15");
      assert.equal(await until.inputValue(), "12:30");
      if (width === 1440) {
        assert.equal(await cancel.evaluate(button => document.activeElement === button), true);
        await page.keyboard.press("Tab");
      }
      assert.equal(await save.evaluate(button => document.activeElement === button), true);
      await page.keyboard.press("Enter");
      await dialog.waitFor({ state: "hidden" });
      await page.locator("#toast", { hasText: "Saved" }).waitFor();
      await page.locator('#main[aria-busy="false"] :focus').and(opener).waitFor();
    } finally { release.resolve(); await context.close(); }
  });
}

test("the account dialog restores focus to the visible account or menu control after a viewport change", async () => {
  const context = await openLocalBrowser(fixture, browser, { width: 390, height: 740 }, true);
  try {
    const page = await context.newPage();
    await page.goto(admin + "/#overview");
    await page.locator('#adminMenu[data-go="more"]').click();
    await page.locator('#main #meBtn[aria-label*="Signed in as "]').waitFor();
    const dialog = page.getByRole("dialog");
    for (const [id, width, nextId] of [["meBtn", 1440, "whoBtn"], ["whoBtn", 390, "adminMenu"]]) {
      const opener = page.locator("#" + id);
      await opener.waitFor();
      await opener.focus();
      await page.keyboard.press("Enter");
      await dialog.waitFor();
      assert.equal(await page.evaluate(() => document.activeElement.id), "sheetTitle");
      await page.setViewportSize({ width, height: 740 });
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await page.evaluate(() => document.activeElement.id), nextId);
    }
  } finally { await context.close(); }
});
