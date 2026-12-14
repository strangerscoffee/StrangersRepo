import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { admin, retail, startEditorFixture, wholesale } from "./editor-integration-fixture.mjs";

const staff = "https://staffstrangerscoffee.com";
const rota = "https://rota.staffstrangerscoffee.com";
const origins = new Set([admin, retail, wholesale, staff, rota]);
const viewportSizes = [
  { name: "phone", width: 320, height: 700, dark: true },
  { name: "desktop", width: 1440, height: 900, dark: false },
];
const navAction = (page, name) => page.getByRole("navigation", { name: "Staff workspaces", exact: true }).getByRole("link", { name, exact: true });

let fixture, browser;
before(async () => {
  fixture = await startEditorFixture({ bindings: { ROTA_HOST: { type: "text", value: new URL(rota).host } } });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => {
  await browser?.close();
  await fixture?.stop();
});

async function localContext({ width, height, dark }) {
  const context = await browser.newContext({
    viewport: { width, height }, colorScheme: dark ? "dark" : "light",
    reducedMotion: "reduce", hasTouch: dark, serviceWorkers: "block",
  });
  const [name, value] = fixture.cookie.split("=");
  await context.addCookies([admin, staff, rota].map(url => ({ name, value, url, httpOnly: true, secure: true, sameSite: "Lax" })));
  await context.routeWebSocket("**/*", route => route.close());
  await fixture.routeBrowser(context, async route => {
    const req = route.request();
    if (!origins.has(new URL(req.url()).origin)) return route.abort("blockedbyclient");
    const body = req.postDataBuffer();
    const response = await fixture.runtime.dispatchFetch(req.url(), {
      method: req.method(), headers: await req.allHeaders(), ...(body ? { body } : {}), redirect: "manual",
    });
    const headers = Object.fromEntries(response.headers);
    delete headers["content-length"];
    delete headers["content-encoding"];
    await route.fulfill({ status: response.status, headers, body: Buffer.from(await response.arrayBuffer()) });
  });
  return context;
}

async function geometry(page, target, minimum = 44) {
  await target.waitFor();
  await page.evaluate(() => document.fonts.ready);
  await target.evaluate(element => element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }));
  const bounds = await target.evaluate(element => {
    const { x, y, width, height } = element.getBoundingClientRect();
    const { clientWidth, clientHeight, scrollWidth } = document.documentElement;
    const points = [0.2, 0.5, 0.8].map(position => document.elementFromPoint(x + width * position, y + height / 2));
    return { x, y, width, height, clientWidth, clientHeight, scrollWidth, hit: points.every(node => element.contains(node)) };
  });
  assert.ok(bounds.scrollWidth <= bounds.clientWidth + 1, "the page has no horizontal scroll");
  assert.ok(bounds.x >= -1 && bounds.x + bounds.width <= bounds.clientWidth + 1, "the action fits the page width");
  assert.ok(bounds.y >= -1 && bounds.y + bounds.height <= bounds.clientHeight + 1, "the action fits the viewport height");
  assert.ok(bounds.height >= minimum - 1 && bounds.width >= minimum - 1, "the action has a usable hit area");
  assert.equal(bounds.hit, true, "the action can be hit across its width");
}

const workflows = [
  {
    name: "admin", url: admin + "/#system-health",
    main: page => page.getByRole("region", { name: "Backups", exact: true }).getByRole("link", { name: "View backups" }),
    async check(page, main) {
      await main.press("Enter");
      await page.waitForURL(url => url.hash === "#settings/data");
      await page.getByRole("heading", { name: "Backups & exports", exact: true }).first().waitFor();
    },
  },
  {
    name: "staff", url: staff + "/",
    main: page => navAction(page, "Kitchen Diary"),
    async check(page, main) {
      assert.equal(await main.getAttribute("aria-current"), "page");
      await main.focus();
      await page.keyboard.press("Tab");
      const next = navAction(page, "Rota");
      assert.equal(await next.evaluate(element => document.activeElement === element), true);
      await page.keyboard.press("Enter");
      await page.waitForURL(url => url.origin === rota);
      await navAction(page, "Rota").waitFor();
      assert.equal(await navAction(page, "Rota").getAttribute("aria-current"), "page");
    },
  },
  {
    name: "rota", url: rota + "/",
    main: page => navAction(page, "Rota"),
    async check(page, main) {
      assert.equal(await main.getAttribute("aria-current"), "page");
      await main.focus();
      await page.keyboard.press("Shift+Tab");
      const previous = navAction(page, "Kitchen Diary");
      assert.equal(await previous.evaluate(element => document.activeElement === element), true);
      await page.keyboard.press("Enter");
      await page.waitForURL(url => url.origin === staff);
      await navAction(page, "Kitchen Diary").waitFor();
      assert.equal(await navAction(page, "Kitchen Diary").getAttribute("aria-current"), "page");
    },
  },
  {
    name: "wholesale", url: wholesale + "/signin",
    main: page => page.getByRole("button", { name: "Sign in", exact: true }),
    async check(page) {
      await page.locator("#username").fill("local-visual-reviewer");
      await page.getByRole("button", { name: "Forgotten your details?" }).press("Enter");
      const identifier = page.getByRole("textbox", { name: "Username or order email" });
      await identifier.waitFor();
      assert.equal(await identifier.inputValue(), "local-visual-reviewer");
      assert.equal(await identifier.evaluate(element => element === document.activeElement), true);
    },
  },
  {
    name: "consumer", url: retail + "/",
    main: page => page.locator(".home-hero-shop"),
    async check(page) {
      const finder = page.locator(".home-hero-actions").getByRole("button", { name: "Find my coffee", exact: true });
      await geometry(page, finder);
      await finder.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Find my coffee", exact: true });
      await dialog.waitFor();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await finder.evaluate(element => document.activeElement === element), true);
    },
  },
];

for (const viewport of viewportSizes) {
  test(`workspace actions remain reachable on ${viewport.name}`, { timeout: 120_000 }, async t => {
    const context = await localContext(viewport);
    try {
      for (const workflow of workflows) {
        await t.test(workflow.name, async () => {
          const page = await context.newPage();
          page.setDefaultTimeout(15_000);
          const errors = [];
          page.on("pageerror", error => errors.push(error.message));
          try {
            await page.goto(workflow.url, { waitUntil: "domcontentloaded" });
            const action = workflow.main(page);
            await geometry(page, action);
            const shots = process.env.WORKSPACE_SHOT_DIR;
            if (shots) {
              await mkdir(shots, { recursive: true });
              await page.screenshot({ path: join(shots, workflow.name + "-" + viewport.name + ".png"), animations: "disabled" });
            }
            await workflow.check(page, action);
            assert.deepEqual(errors, []);
          } finally { await page.close(); }
        });
      }
    } finally { await context.close(); }
  });
}
