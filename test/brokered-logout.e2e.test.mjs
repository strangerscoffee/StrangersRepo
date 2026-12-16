import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

test("a blocked logout covers the matching browser session across hosts without sharing employee IDs", async t => {
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const context = await browser.newContext();
  const tag = "4".repeat(64);
  const owner = "employee-private";
  const open = async (host, sessionTag) => {
    const page = await context.newPage();
    await page.route("https://" + host + "/**", r => r.fulfill({ contentType: "text/html", body: "<main>Staff record</main>" }));
    await page.goto("https://" + host + "/");
    await page.evaluate(({ id, tag }) => {
      window.fetch = async path => {
        if (path === "/api/auth/logout") throw new Error("connection interrupted");
        return Response.json({ user: { id, role: "admin" }, logoutScope: { domain: "staff.example", tag } });
      };
    }, { id: owner, tag: sessionTag });
    await page.addScriptTag({ path: fileURLToPath(new URL("../public/shared/core.js", import.meta.url)) });
    await page.evaluate(() => SC.startSession());
    return page;
  };
  const source = await open("staff.example", tag);
  const linked = await open("rota.staff.example", tag);
  const independent = await open("admin.staff.example", "5".repeat(64));
  assert.equal(await source.evaluate(() => SC.signOut()), false);
  const cookies = await context.cookies("https://rota.staff.example/");
  assert.deepEqual(cookies.map(c => [c.name, c.value, c.secure]), [["sfbb_end_" + tag, "1", true]]);
  assert.ok(!JSON.stringify(cookies).includes(owner));
  assert.equal(await linked.evaluate(() => SC.ensureSession()), false);
  assert.equal(await linked.getByText("Staff record").isVisible(), false);
  assert.equal(await independent.evaluate(() => SC.ensureSession()), true);
  assert.equal(await independent.getByText("Staff record").isVisible(), true);
});
