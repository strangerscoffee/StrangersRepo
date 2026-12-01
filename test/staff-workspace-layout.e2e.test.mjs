import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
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
