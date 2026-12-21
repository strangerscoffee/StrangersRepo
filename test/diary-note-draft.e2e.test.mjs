import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { SETUP_CODE, startServer } from "./harness.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
let server, browser, cookie;
before(async () => {
  server = await startServer({ vars: { COOKIE_DOMAIN: "" } });
  const setup = await fetch(server.base + "/api/auth/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: SETUP_CODE, name: "Test Owner", username: "owner", password: "owner-test-password" }),
  });
  assert.equal(setup.status, 200);
  const [name, value] = setup.headers.getSetCookie().find(c => c.startsWith("sfbb_session=")).split(";")[0].split("=");
  cookie = { name, value, url: server.base };
  const settings = await fetch(server.base + "/api/db/set", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: name + "=" + value },
    body: JSON.stringify({ path: "settings/main", data: { startDate: "2020-01-01", startSet: true, weekly: [{id:"wash",t:"Wash hands"}] } }),
  });
  assert.equal(settings.status, 200);
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await server?.stop(); });

for (const [label, width] of [["phone", 390], ["desktop", 1440]]) {
  test(`diary notes survive closing their own cards on ${label}`, { timeout: 45000 }, async () => {
    const context = await browser.newContext({ viewport: { width, height: 840 }, hasTouch: width < 1024, isMobile: width < 1024, reducedMotion: "reduce" });
    await context.addCookies([cookie]);
    const page = await context.newPage();
    try {
      for (const [tab, selector, card, prev, next, save, discard] of [
        ["day", "#problems", "#probCard", "#dayPrev", "#dayNext", "#saveProb", "#discardProb"],
        ["week", "#wkNotes", "#wkNoteCard", "#wkPrev", "#wkNext", "#wkSaveNote", "#wkDiscardNote"],
      ]) {
        await page.goto(server.base + "/?site=roastery#" + tab);
        await page.locator(`[data-panel="${tab}"][aria-busy="false"]`).waitFor();
        const note = page.locator(selector), toggle = page.locator(card + " .sec"), saveButton = page.locator(save);
        if (await note.isHidden()) await toggle.click();
        assert.ok((await saveButton.boundingBox()).height >= 44);
        const draft = "Draft for " + label + " " + tab;
        await note.fill(draft);
        await toggle.click();
        assert.ok(await note.isHidden());
        await toggle.click();
        assert.equal(await note.inputValue(), draft);
        await page.locator(prev).click();
        assert.notEqual(await note.inputValue(), draft, "draft stays with its original date");
        await page.locator(next).click();
        if (await note.isHidden()) await toggle.click();
        assert.equal(await note.inputValue(), draft);
        await saveButton.click();
        // Discard goes once this save is confirmed. The message alone could still be the last note's.
        await page.locator(discard).waitFor({ state: "hidden" });
        await page.getByText("Note saved", { exact: true }).waitFor();
        await toggle.click();
        await toggle.click();
        assert.equal(await note.inputValue(), draft);
        assert.ok(await page.locator(discard).isHidden());
        await note.fill("Discard this draft");
        await page.locator(discard).click();
        assert.equal(await note.inputValue(), draft);
        assert.ok(await note.evaluate(element => element === document.activeElement));

        const submitted = "Pending save for " + tab;
        const release = Promise.withResolvers();
        const writes = /\/api\/db\/(set|update)$/;
        function isSubmitted(request) {
          if (!writes.test(request.url())) return false;
          const body = request.postDataJSON();
          const value = body.data ?? body.patch;
          return (value?.problems ?? value?.notes)?.text === submitted;
        }
        const holdSave = async route => {
          if (isSubmitted(route.request())) await release.promise;
          await route.continue();
        };
        // Discard must restore the acknowledged text even before the next snapshot arrives.
        const poll = Promise.withResolvers();
        const holdPoll = async route => { await poll.promise; await route.continue(); };
        await page.route("**/api/db/poll", holdPoll);
        await page.route(writes, holdSave);
        try {
          await note.fill(submitted);
          await Promise.all([page.waitForRequest(isSubmitted), saveButton.click()]);
          assert.ok(await saveButton.isDisabled());
          await note.fill("New edit during save");
          release.resolve();
          await page.waitForFunction(id => !document.querySelector(id).disabled, save);
          assert.equal(await note.inputValue(), "New edit during save");
          await page.locator(discard).click();
          assert.equal(await note.inputValue(), submitted);
        } finally {
          release.resolve();
          poll.resolve();
          await page.unroute("**/api/db/poll", holdPoll);
          await page.unroute(writes, holdSave);
        }
      }
      await page.goto(server.base + "/?site=roastery#setup");
      await page.locator('[data-panel="setup"][aria-busy="false"]').waitFor();
      for (const selector of [".chk-row .grip", ".chk-row button.danger"]) {
        const { width, height } = await page.locator(selector).first().boundingBox();
        assert.ok(width >= 44 && height >= 44, selector);
      }
      const remove = page.locator("#ceWeekly button.danger").first();
      await remove.press("Enter");
      assert.equal(await remove.getAttribute("aria-label"), "Confirm: Delete check");
      await remove.press("Escape");
      assert.equal(await remove.getAttribute("aria-label"), "Delete check");
      await remove.press("Enter");
      await remove.press("Enter");
      assert.ok(await page.locator('[data-addchk="weekly"]').evaluate(button => button === document.activeElement));
    } finally { await context.close(); }
  });
}
