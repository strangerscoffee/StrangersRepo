// The private staging site in a browser, on its real addresses (all of them answered by this machine): the passcode,
// one staff sign-in across the diary, orders, rota and Admin, and the marker at every size. Run with `npm run test:e2e`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { SETUP_CODE } from "./harness.mjs";
import { origins, PASSCODE, startStaging } from "./staging-fixture.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }

const PAGES = { Diary: origins.diary + "/", Orders: origins.diary + "/orders", Rota: origins.rota + "/", Admin: origins.admin + "/", Wholesale: origins.wholesale + "/", Shop: origins.shop + "/", Emails: origins.diary + "/staging/outbox" };
const SIZES = { phone: { width: 390, height: 844 }, "small phone": { width: 320, height: 640 }, iPad: { width: 820, height: 1180 }, desktop: { width: 1366, height: 900 } };
let site, browser;

before(async () => {
  site = await startStaging({ https: true });
  await site.open();
  const made = await site.json("POST", origins.diary + "/api/auth/setup", { name: "Alex Example", username: "alex", password: "alex-password-1", code: SETUP_CODE });
  assert.equal(made.status, 200, made.raw);
  const { port } = await site.runtime.ready;
  browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    // Every address, whatever it is, leads to this machine, so a mistake here can't reach a real site.
    args: ["--no-proxy-server", `--host-resolver-rules=MAP * 127.0.0.1:${port}`],
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !/proxy/i.test(name))),
  });
});
after(async () => {
  await browser?.close();
  await site?.stop();
  assert.deepEqual(site?.outside, []);
});

async function open(options = {}) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: SIZES.desktop, ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const faults = [];
  page.on("pageerror", (error) => faults.push(error.message));
  page.on("console", (message) => { if (/Content Security Policy/i.test(message.text())) faults.push(message.text()); });
  return { context, page, faults };
}
async function enter(page) {
  await page.getByLabel("Staging passcode").fill(PASSCODE);
  await page.getByRole("button", { name: "Open staging" }).click();
}
async function signIn(page) {
  await page.goto(origins.diary + "/");
  await enter(page);
  await page.locator("#username").fill("alex");
  await page.locator("#password").fill("alex-password-1");
  await page.locator("#password").press("Enter");
  await page.waitForURL(origins.diary + "/");
}
const marker = (page) => page.locator("#sc-staging");

test("the passcode opens the page asked for, then one staff sign-in covers the staff addresses", async () => {
  const { context, page, faults } = await open();
  // A live sign-in on the same device: browsers send its cookie to staging too.
  await context.addCookies([{ name: "sfbb_session", value: "live-session", domain: ".staffstrangerscoffee.com", path: "/", secure: true, httpOnly: true }]);
  await page.goto(origins.shop + "/");
  await page.getByLabel("Staging passcode").fill("not-the-passcode");
  await page.getByRole("button", { name: "Open staging" }).click();
  await page.getByRole("alert").filter({ hasText: "That isn't the passcode." }).waitFor();
  await enter(page);
  await page.waitForURL(origins.shop + "/"); await marker(page).waitFor();

  await page.goto(origins.wholesale + "/"); await page.waitForURL(origins.wholesale + "/signin"); await marker(page).waitFor();
  // From the rota to staging's own sign-in page and back.
  await page.goto(origins.rota + "/"); await page.waitForURL(origins.diary + "/signin?**");
  await page.locator("#username").fill("alex"); await page.locator("#password").fill("alex-password-1"); await page.locator("#password").press("Enter");
  await page.waitForURL(origins.rota + "/");
  await page.locator("#appbar").getByText("AE").waitFor();
  for (const [link, url] of [["Diary", PAGES.Diary], ["Orders", PAGES.Orders], ["Admin", PAGES.Admin], ["Emails", PAGES.Emails]]) {
    await marker(page).getByRole("link", { name: link, exact: true }).click();
    await page.waitForURL((address) => address.href.startsWith(url));
    assert.equal(new URL(page.url()).pathname.startsWith("/signin"), false, link);
    await marker(page).waitFor();
  }

  // Signing out ends staging's session and leaves the live one alone.
  await page.goto(origins.diary + "/");
  await page.evaluate(() => { void window.SC.signOut(); }); // goes to the sign-in page by itself
  await page.waitForURL(origins.diary + "/signin**");
  const cookies = await context.cookies();
  assert.equal(cookies.find((c) => c.name === "sfbb_session")?.value, "live-session");
  assert.deepEqual(cookies.filter((c) => c.name !== "sfbb_session" && !/^(?:__Host-)?dev_/.test(c.name)).map((c) => c.name), [], "only staging names");
  assert.equal(cookies.some((c) => c.name === "dev_sfbb_session"), false);
  assert.deepEqual(faults, []);
  await context.close();
});

test("the passcode works first on any address, though the page then moves on to another", async () => {
  // A browser that checks a form's destination also checks everywhere it is sent on to.
  for (const [first, then] of [[origins.rota + "/", "/signin?next="], [origins.admin + "/", "/signin?next="], [origins.rota + "/staging/data", "/signin?next=%2Fstaging%2Fdata"]]) {
    const { context, page, faults } = await open();
    await page.goto(first);
    await enter(page);
    await page.waitForURL((url) => url.href.startsWith(origins.diary + then));
    await marker(page).waitFor();
    assert.deepEqual(faults, [], first);
    await context.close();
  }
});

test("nothing on the shop or ordering pages leads to a live address, once their scripts have run", async () => {
  const { context, page } = await open();
  await page.goto(origins.shop + "/");
  await enter(page);
  const live = /^https?:\/\/(?:[\w-]+\.)*(?:staff)?strangerscoffee\.(?:com|trade)(?:[:/?#]|$)/, ours = /^https:\/\/(?:\w+\.)?dev\.staffstrangerscoffee\.com(?:[/?#]|$)/;
  const seen = new Set(), queue = [origins.shop + "/", origins.shop + "/coffee/p/online-gift-card/", origins.shop + "/coffee/p/in-store-gift-card/", origins.shop + "/coffee/p/house-blend/", origins.shop + "/contact/", origins.wholesale + "/signin", origins.wholesale + "/terms", origins.wholesale + "/privacy"];
  while (queue.length) {
    const url = queue.shift();
    if (seen.has(url)) continue;
    seen.add(url);
    await page.goto(url, { waitUntil: "load" });
    // The product pages say when they are drawn.
    await page.waitForFunction(() => !document.querySelector("[data-retail-product][aria-busy=true]"));
    const links = await page.evaluate(() => [...document.querySelectorAll("a[href], area[href], form[action]")].map((el) => el.href || el.action));
    assert.deepEqual(links.filter((link) => live.test(link) && !ours.test(link)), [], url);
    for (const link of links) { const { origin, pathname } = new URL(link, url); if (origin === origins.shop && !pathname.startsWith("/consumer-auth/")) queue.push(origin + pathname); }
  }
  assert.ok(seen.size > 14, `${seen.size} pages`);
  await page.goto(origins.shop + "/coffee/p/online-gift-card/");
  await page.locator(".retail-voucher-actions").getByRole("button", { name: "Gift cards aren’t sold on staging", disabled: true }).waitFor();
  assert.equal(await page.locator(".retail-voucher-actions a").count(), 1, "only the terms");
  await context.close();
});

test("the browser's own sign-out cookies carry staging's prefix", async () => {
  const { context, page } = await open();
  await signIn(page);
  await page.waitForFunction(() => !!window.SC);
  // With the server out of reach, the sign-out is kept in a cookie for the next visit.
  await page.route("**/api/auth/logout", (route) => route.abort());
  await page.evaluate(() => Promise.race([Promise.resolve(window.SC.signOut()).catch(() => {}), new Promise((r) => setTimeout(r, 3000))])).catch(() => {});
  const names = (await context.cookies()).map((c) => c.name);
  assert.ok(names.some((name) => /^dev_sfbb_(?:logout_pending|end_)/.test(name)), names.join());
  assert.equal(names.some((name) => /^sfbb_/.test(name)), false, names.join());
  await context.close();
});

for (const [size, viewport] of Object.entries(SIZES)) for (const colorScheme of ["light", "dark"]) {
  test(`the marker is at the top of every page and covers nothing: ${size}, ${colorScheme}`, async () => {
    const { context, page, faults } = await open({ viewport, colorScheme, hasTouch: size !== "desktop" });
    await signIn(page);
    for (const [name, url] of Object.entries(PAGES)) {
      await page.goto(url, { waitUntil: "load" });
      await marker(page).waitFor();
      if (name === "Diary" || name === "Rota") await page.locator("#appbar").waitFor();
      // The screen that hides a page until its sign-in is checked covers everything, the marker included.
      await page.waitForFunction(() => !document.querySelector("#sc-session-shield[open]"));
      const look = () => page.evaluate(() => {
        const strip = document.getElementById("sc-staging"), at = strip.getBoundingClientRect();
        const over = [...document.querySelectorAll("body *")].filter((el) => {
          if (strip.contains(el) || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
          const box = el.getBoundingClientRect();
          return box.width > 1 && box.height > 1 && box.top < at.bottom - 0.5 && box.bottom > at.top + 0.5 && box.left < at.right && box.right > at.left;
        });
        const links = [...strip.querySelectorAll("a")];
        return { top: at.top, left: at.left, width: at.width, bottom: at.bottom, over: over.map((el) => el.tagName + "." + el.className).slice(0, 5),
          linksIn: links.every((a) => { const box = a.getBoundingClientRect(); return box.top >= at.top && box.bottom <= at.bottom && box.right <= innerWidth; }), sideways: document.documentElement.scrollWidth - innerWidth,
          colours: [getComputedStyle(strip).color, getComputedStyle(strip).backgroundColor].join() };
      });
      const first = await look();
      assert.deepEqual([first.top, first.left, first.width], [0, 0, viewport.width], name);
      assert.ok(first.bottom <= 52, `${name}: ${first.bottom}px tall`);
      assert.deepEqual(first.over, [], name); assert.equal(first.linksIn, true, name + " links"); assert.ok(first.sideways <= 0, name + " scrolls sideways");
      assert.equal(first.colours, colorScheme === "dark" ? "rgb(255, 227, 161),rgb(61, 46, 6)" : "rgb(58, 42, 0),rgb(255, 217, 120)");

      // It leaves with the page, and the site's own pinned bar is then where it is on live.
      await page.evaluate((y) => window.scrollTo(0, y), first.bottom);
      await page.waitForFunction(() => document.getElementById("sc-staging").getBoundingClientRect().bottom <= 0);
      await page.waitForFunction(() => [...document.querySelectorAll(".appbar, .sidebar, header.top")].every((el) => parseFloat(getComputedStyle(el).marginTop) === 0));
      await page.emulateMedia({ media: "print" });
      assert.deepEqual(await page.evaluate(() => [getComputedStyle(document.getElementById("sc-staging")).display, getComputedStyle(document.documentElement).paddingTop]), ["none", "0px"], name + " in print");
      await page.emulateMedia({ media: null });
    }
    assert.deepEqual(faults, []);
    await context.close();
  });
}

test("Admin links to staging's shop, and a shop account that can't be reached says so politely", async () => {
  const { context, page } = await open();
  await signIn(page);
  await page.goto(origins.admin + "/");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.shopOrigin), origins.shop);
  assert.equal(await page.evaluate(async () => (await import("/api/admin/consumer/editor/assets/editor-model.js")).shopOrigin), origins.shop);
  await page.goto(origins.shop + "/");
  const reply = await page.evaluate(async () => {
    const r = await fetch("/consumer-auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "sam@example.com", password: "made-up-password" }) });
    return { status: r.status, body: await r.json() };
  });
  assert.equal(reply.status, 503); assert.match(reply.body.message, /[Tt]ry again/);
  await context.close();
});
