import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { SETUP_CODE, serverTimeIs, startServer } from "./harness.mjs";

const { chromium, webkit } = createRequire(import.meta.url)("playwright");
const day = "2026-12-02", stamp = Date.parse(day + "T08:00:00Z");
let server, browser, owner, staff;
const cookieOf = response => response.headers.getSetCookie().find(cookie => cookie.startsWith("sfbb_session=")).split(";")[0];
async function post(path, data, cookie = owner) {
  const response = await fetch(server.base + path, {
    method: "POST", headers: { "content-type": "application/json", cookie: cookie || "" }, body: JSON.stringify(data),
  });
  assert.ok(response.ok, await response.clone().text());
  return response;
}
const set = (path, data) => post("/api/db/set", { path, data });

before(async () => {
  server = await startServer({ vars: { COOKIE_DOMAIN: "" } });
  browser = process.env.UI_BROWSER === "webkit" ? await webkit.launch() :
    await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  owner = cookieOf(await post("/api/auth/setup", { code: SETUP_CODE, name: "Test Owner", username: "owner", password: "owner-test-password" }));
  await post("/api/admin/users", { name: "Sam Patel", username: "sam", role: "staff", password: "initial-test-password" });
  staff = cookieOf(await post("/api/auth/change", { username: "sam", password: "initial-test-password", newPassword: "new-test-password" }));
  await set("settings/main", {
    units: [{ id: "f1", name: "Counter fridge", kind: "fridge" }, { id: "f2", name: "Prep freezer", kind: "freezer" }],
    opening: [{ id: "sink", t: "Check the handwash station" }], closing: [{ id: "bins", t: "Empty the bins" }],
    closedDays: [], weekly: [], startDate: "2026-11-20", startSet: true,
  });
  await set("days/2026-12-01", { date: "2026-12-01", opening: { items: { sink: true } } });
  await set("cleaning/espresso", { name: "Deep-clean espresso machine", freq: "daily", lastAt: stamp - 3 * 864e5 });
});
after(async () => { await browser?.close(); await server?.stop(); });

for (const [width, height] of [[390, 844], [1440, 900]]) {
  test(`Today keeps the next action, reminders and signature accessible at ${width}px`, async () => {
    await post("/api/db/delete", { path: "days/" + day });
    const context = await browser.newContext({
      viewport: { width, height }, hasTouch: width < 1024, isMobile: width < 1024, reducedMotion: "reduce",
    });
    try {
      const [name, value] = staff.split("=");
      await context.addCookies([{ name, value, url: server.base }]);
      const page = await context.newPage();
      await page.clock.setFixedTime(stamp);
      await serverTimeIs(page, stamp);
      await page.goto(server.base + "/?site=roastery#day");
      await page.locator("#dayAlerts .alert").nth(1).waitFor();
      const work = page.locator("#dayProgressCard"), fridge = work.locator("#t_f1"), freezer = work.locator("#t_f2");
      assert.equal(await work.locator("#units input").count(), 2);
      assert.equal(await page.locator("#t_f1").count(), 1);
      assert.match(await work.innerText(), /Counter fridge[\s\S]*5°C or below/);
      const panel = await work.boundingBox(), alerts = await page.locator("#dayAlerts").boundingBox();
      if (width < 1024) {
        const input = await fridge.boundingBox(), dock = await page.locator(".staff-workspaces-dock").boundingBox();
        assert.ok(input.y >= 0 && input.y + input.height <= dock.y);
        assert.ok(alerts.y >= panel.y + panel.height);
      } else assert.ok(alerts.x >= panel.x + panel.width);
      await work.getByRole("button", { name: "Temps: to do. Go to it", exact: true }).click();
      assert.equal(await page.evaluate(() => scrollY), 0);
      assert.ok(await fridge.evaluate(input => input === document.activeElement));
      await fridge.fill("4.");
      await fridge.evaluate(input => { input.setSelectionRange(1, 1); renderDay(); });
      assert.deepEqual(await fridge.evaluate(input => [input === document.activeElement, input.value, input.selectionStart]), [true, "4.", 1]);

      await fridge.fill("12"); await fridge.blur();
      await work.locator("#tempAdvice .advice").waitFor();
      assert.match(await work.locator("#tempAdvice").innerText(), /Counter fridge is out of range/);
      await fridge.fill("4.2"); await fridge.blur();
      await freezer.fill("-19"); await freezer.press("Tab");
      await work.getByRole("checkbox", { name: "Check the handwash station", exact: true }).waitFor();
      assert.ok(await page.evaluate(() => document.activeElement !== document.body),
        "the Tab destination remains focused when live data advances the task");
      const openingDone = work.locator("#openFoot button");
      await openingDone.focus(); await page.keyboard.press("Enter");
      await work.getByRole("checkbox", { name: "Empty the bins", exact: true }).waitFor();
      assert.ok(await work.locator("#closeCard > .sec").evaluate(button => button === document.activeElement));
      const closingDone = work.locator("#closeFoot button");
      await closingDone.focus(); await page.keyboard.press("Enter");
      const sign = work.getByRole("button", { name: /Sign off as Sam/ });
      await sign.waitFor();
      assert.ok(await sign.evaluate(button => button === document.activeElement));
      await page.waitForFunction(() => S.days[S.date]?.closing?.items?.bins === true);
      assert.equal(await page.evaluate(() => !!S.days[S.date]?.signed), false);
      await sign.click();
      await work.locator("#signCard.done").waitFor();
      assert.match(await work.locator("#signCard").innerText(), /By Sam Patel/);
      await page.reload();
      await work.locator("#signCard.done").waitFor();
      const record = (await (await post("/api/db/get", { path: "days/" + day })).json()).data;
      assert.equal(record.temps.f1.am.v, 4.2);
      assert.equal(record.temps.f2.am.v, -19);
      assert.equal(record.opening.items.sink, true);
      assert.equal(record.closing.items.bins, true);
      assert.equal(record.signed.name, "Sam Patel");
    } finally {
      await context.close();
    }
  });
}
