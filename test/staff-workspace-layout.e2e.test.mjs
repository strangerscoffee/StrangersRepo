import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startServer, SETUP_CODE } from "./harness.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const cases = [
  { width: 320, height: 640, colorScheme: "dark" },
  { width: 393, height: 852, colorScheme: "light" },
  { width: 1024, height: 768, colorScheme: "light" },
  { width: 1440, height: 900, colorScheme: "dark" },
];
const workspaces = [
  { path: "/", label: "Kitchen Diary" },
  { path: "/rota/#leave", label: "Rota" },
  { path: "/orders#dispatch", label: "Wholesale" },
];

let server;
let browser;
let auth;

before(async () => {
  server = await startServer({ vars: { ROTA_HOST: "", COOKIE_DOMAIN: "" } });
  const response = await fetch(server.base + "/api/auth/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Layout Test Admin",
      username: "layout-test",
      password: "sample-layout-password",
      code: SETUP_CODE,
    }),
  });
  assert.equal(response.status, 200);
  const session = response.headers.getSetCookie().find(cookie => /^sfbb_session=/.test(cookie));
  assert.ok(session);
  const [name, value] = session.split(";")[0].split("=", 2);
  auth = { name, value, url: server.base };
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

for (const { width, height, colorScheme } of cases) {
  test(`staff navigation reflows and skips to content at ${width}px in ${colorScheme} mode`, async () => {
    const context = await browser.newContext({
      viewport: { width, height },
      colorScheme,
      hasTouch: width < 1024,
      isMobile: width < 1024,
    });
    await context.addCookies([auth]);
    try {
      const page = await context.newPage();
      for (const { path, label } of workspaces) {
        await page.goto(server.base + path);
        const nav = page.getByRole("navigation", { name: "Staff workspaces", exact: true });
        await nav.getByRole("link", { name: label, exact: true }).waitFor();
        const selected = await nav.locator('[aria-current="page"]').innerText();
        assert.equal(selected, label, path);

        const layout = await nav.evaluate(element => {
          const bounds = element.getBoundingClientRect();
          return {
            pageOverflow: document.documentElement.scrollWidth > innerWidth + 1,
            navClipped: bounds.left < -1 || bounds.right > innerWidth + 1,
            shortLinks: [...element.querySelectorAll("a")]
              .filter(link => link.getBoundingClientRect().height < 44).length,
          };
        });
        assert.deepEqual(layout, { pageOverflow: false, navClipped: false, shortLinks: 0 }, path);

        const skip = page.getByRole("link", { name: "Skip to content", exact: true });
        const hash = new URL(page.url()).hash;
        await skip.waitFor();
        // Start sequential focus in the document after the session dialog closes.
        await page.locator("body").evaluate(body => {
          body.tabIndex = -1;
          body.focus();
        });
        await page.keyboard.press("Tab");
        assert.equal(await skip.evaluate(element => element === document.activeElement), true, path);
        assert.ok(await skip.evaluate(element => element.getBoundingClientRect().top >= 0), path);
        await page.keyboard.press("Enter");
        const mainId = (await skip.getAttribute("href")).slice(1);
        assert.equal(await page.evaluate(() => document.activeElement.id), mainId, path);
        assert.equal(new URL(page.url()).hash, hash, path);
      }
    } finally {
      await context.close();
    }
  });
}

test("each Staff section has a straight selection line and remains visible at phone widths", async () => {
  const screenshots = process.env.STAFF_TAB_SHOTS;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const journeys = [
    { name: "diary", path: "/", labels: ["Today", "Week", "Records", "More"] },
    { name: "rota", path: "/rota/#more", labels: ["More", "Week", "My shifts", "Holidays", "Requests"] },
  ];
  for (const width of [320, 390, 1440]) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, colorScheme: width < 1024 ? "dark" : "light", reducedMotion: "reduce" });
    await context.addCookies([auth]);
    try {
      const page = await context.newPage();
      for (const { name, path, labels } of journeys) {
        await page.goto(server.base + path);
        const desktop = width >= 1024;
        const bar = page.locator(desktop ? ".staff-workspaces-wide" : "#tabbar");
        const tabs = bar.locator(desktop ? "a" : "button.tab");
        for (const label of desktop ? labels.slice(0, 1) : labels) {
          const expected = desktop ? (name === "diary" ? "Kitchen Diary" : "Rota") : label;
          const tab = tabs.filter({ has: page.getByText(expected, { exact: true }) });
          if (!desktop) await tab.click();
          await tab.and(bar.locator('[aria-current="page"]')).waitFor();
          await page.evaluate(() => document.fonts.ready);
          if (name === "rota") await page.locator("#page[aria-busy=false]").waitFor();
          const geometry = await bar.evaluate((nav, desktop) => {
            const rect = nav.getBoundingClientRect();
            return [...nav.querySelectorAll(desktop ? "a" : "button.tab")].map(tab => {
              const title = tab.querySelector("span:not(.n)");
              const titleBox = title.getBoundingClientRect();
              const { x, y, right, width, height } = tab.getBoundingClientRect();
              const underline = getComputedStyle(tab, "::after"), button = getComputedStyle(tab);
              return { label: title.textContent, width, height, x, y, right, baseline: titleBox.bottom,
                hidden: x < rect.left - 1 || right > rect.right + 1 || titleBox.left < x - 1 || titleBox.right > right + 1,
                active: tab.getAttribute("aria-current") === "page", line: underline.content !== "none",
                lineHeight: underline.blockSize, lineRadius: underline.borderRadius, buttonBorder: button.borderBottomWidth };
            });
          }, desktop);
          assert.equal(geometry.length, desktop ? 3 : labels.length);
          const active = geometry.find(tab => tab.active);
          assert.equal(active.label, expected);
          for (const [index, tab] of geometry.entries()) {
            assert.ok(!tab.hidden && tab.height >= 44 && tab.width >= 44, JSON.stringify({ name, width, label, tab }));
            assert.equal(tab.line, tab.active);
            assert.equal(tab.buttonBorder, "0px");
            if (tab.active) assert.deepEqual([tab.lineHeight, tab.lineRadius], ["2px", "0px"]);
            if (index) assert.ok(Math.abs(tab.x - geometry[index - 1].right - 8) < 1, JSON.stringify(geometry));
            assert.ok(Math.abs(tab.baseline - geometry[0].baseline) < 1, JSON.stringify(geometry));
          }
          if (screenshots) await page.screenshot({ path: join(screenshots, `${width}-${name}-${label.toLowerCase().replaceAll(" ", "-")}.jpg`), animations: "disabled" });
        }
      }
    } finally { await context.close(); }
  }
});
