import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startPrepareFixture } from "./rota-prepare-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
let browser;
before(async () => {
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(() => browser?.close());

for (const [device, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 393, height: 852 }]]) {
  test(`Prepare selects the captured publication and reviews a replacement on ${device}`, { timeout: 90000 }, async t => {
    const f = await startPrepareFixture();
    t.after(() => f.srv.stop());
    const context = await browser.newContext({ viewport, hasTouch: device === "phone" });
    t.after(() => context.close());
    const [name, value] = f.admin.split("=");
    await context.addCookies([{ name, value, url: f.srv.base }]);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(f.url);
    await page.getByRole("button", { name: "Prepare week", exact: true }).click();
    const panel = page.getByRole("region", { name: "Prepare week" });
    await panel.getByRole("button", { name: "Last published week", exact: true }).click();
    await panel.getByText(/Week of .*published /).waitFor();
    const compare = panel.getByText("Compare replacement", { exact: true });
    await panel.getByText("Already on the rota", { exact: true }).click();
    await compare.first().click();
    const replacement = compare.first().locator("..");
    await replacement.getByText("Taylor Brooks", { exact: false }).waitFor();
    await replacement.getByText("Alex Morgan", { exact: false }).waitFor();
    const select = replacement.getByRole("button", { name: "Review this replacement" });
    await select.click();
    await panel.getByText("Replacement selected", { exact: true }).waitFor();
    assert.equal((await f.view()).shifts.find(s => s.id === f.manual.id).start, "09:00");

    await panel.getByRole("button", { name: "Saved routines", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Switch preparation source?" });
    await dialog.getByRole("button", { name: "Keep reviewing" }).click();
    await panel.getByText("Replacement selected", { exact: true }).waitFor();
    await panel.getByRole("button", { name: "Apply to draft" }).click();
    await panel.getByText(/1 shift replaced/).waitFor();
    assert.equal((await f.view()).shifts.find(s => s.id === f.manual.id).start, "08:00");
    assert.equal((await f.view()).published, false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    assert.deepEqual(errors, []);
  });
}
