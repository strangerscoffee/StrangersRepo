import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { SETUP_CODE, startServer } from "./harness.mjs";

const { chromium, webkit } = createRequire(import.meta.url)("playwright");
const engine = process.env.UI_BROWSER || "chromium";
let browser, server, session;

before(async () => {
  assert.ok(["chromium", "webkit"].includes(engine), "UI_BROWSER must be chromium or webkit");
  server = await startServer({ vars: { ROTA_HOST: "", COOKIE_DOMAIN: "" } });
  const response = await fetch(server.base + "/api/auth/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "UI Test Admin", username: "ui-test-admin", password: "ui-layout-password", code: SETUP_CODE }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.getSetCookie().find(value => value.startsWith("sfbb_session="));
  assert.ok(cookie, "setup issued a staff session");
  const [name, value] = cookie.split(";")[0].split("=");
  session = { name, value, url: server.base };
  browser = engine === "webkit" ? await webkit.launch() :
    await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

for (const width of [440, 320]) {
  test(`Diary and Admin controls stay reachable in a dark ${width}px phone viewport (${engine})`, async () => {
    const context = await browser.newContext({
      viewport: { width, height: 840 }, isMobile: true, hasTouch: true, locale: "en-GB",
      colorScheme: "dark", reducedMotion: "reduce",
    });
    try {
      await context.addCookies([session]);
      const page = await context.newPage();
      await page.goto(server.base + "/");
      const day = page.getByRole("button", { name: "Previous day", exact: true });
      const date = page.locator("#dayDate");
      await page.waitForFunction(() => Boolean(document.getElementById("dayDate")?.value));
      const today = await date.inputValue();
      await day.tap();
      const next = page.getByRole("button", { name: "Next day", exact: true });
      await next.scrollIntoViewIfNeeded();
      const bounds = await Promise.all([day, date, next].map(control => control.boundingBox()));
      assert.ok(bounds.every(Boolean));
      assert.ok(bounds[0].x + bounds[0].width <= bounds[1].x && bounds[1].x + bounds[1].width <= bounds[2].x,
        "the entire native date input fits strictly between its arrows");
      await next.tap();
      assert.equal(await date.inputValue(), today);

      await page.goto(server.base + "/admin#people");
      const people = page.locator('[data-sc-slider="admin-people-filter"]');
      await people.getByRole("button", { name: "Never signed in", exact: true }).tap();
      await page.waitForFunction(() => {
        const track = document.querySelector('[data-sc-slider="admin-people-filter"][data-sc-slider-ready]');
        const active = track?.querySelector('[data-filter="new"][aria-pressed="true"]');
        if (!active) return false;
        const thumb = getComputedStyle(track, "::before");
        const [x, y = 0] = thumb.translate.split(" ").map(parseFloat);
        return Math.abs(x - active.offsetLeft) <= 1 && Math.abs(y - active.offsetTop) <= 1 &&
          Math.abs(parseFloat(thumb.width) - active.offsetWidth) <= 1 &&
          Math.abs(parseFloat(thumb.height) - active.offsetHeight) <= 1 &&
          thumb.borderTopLeftRadius === getComputedStyle(active).borderTopLeftRadius;
      });
      const radiusFits = await people.evaluate(track => {
        const active = track.querySelector('[aria-pressed="true"]');
        const style = getComputedStyle(track);
        const inner = parseFloat(getComputedStyle(active).borderTopLeftRadius);
        const outer = parseFloat(style.borderTopLeftRadius);
        return inner < active.offsetHeight / 2 && Math.abs(outer - inner - parseFloat(style.paddingLeft)) <= 1;
      });
      assert.ok(radiusFits, "the multi-row filter frame follows the inset button corners");

      await page.goto(server.base + "/admin#wholesale/royal-mail/labels");
      await page.getByRole("heading", { name: "Generated labels", exact: true }).waitFor();
      const nav = page.getByRole("navigation", { name: "Royal Mail workspace" });
      const tabs = nav.getByRole("button");
      // Check all five bounds before a tap can auto-scroll a clipped button into view.
      assert.deepEqual(await tabs.evaluateAll(buttons => {
        const track = buttons[0].parentElement.getBoundingClientRect();
        return buttons.filter(button => {
          const rect = button.getBoundingClientRect();
          return rect.left < track.left - 1 || rect.right > track.right + 1 ||
            rect.top < track.top - 1 || rect.bottom > track.bottom + 1 || rect.right > innerWidth + 1;
        }).map(button => button.textContent);
      }), []);
      for (const label of ["Dispatch queue", "Delivery issues", "Shipping settings", "Setup checks", "Labels"]) {
        const button = nav.getByRole("button", { name: label, exact: true });
        await button.tap();
        if (label === "Shipping settings" || label === "Setup checks") {
          const subpage = label === "Shipping settings" ? "royal-mail" : "carrier-checks";
          await page.locator(`#main[aria-busy="false"] [data-setting-page="${subpage}"]`).waitFor();
          await page.goBack();
          await nav.waitFor();
        } else await button.and(page.locator('[aria-current="page"]')).waitFor();
      }
    } finally {
      await context.close();
    }
  });
}
