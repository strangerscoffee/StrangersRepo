// The private staging site in a browser, on its real address (answered by this machine): one
// login across the diary, orders, rota and Admin, and the marker at every size. Run with `npm run test:e2e`; set
// STAGING_SHOTS to a folder to keep pictures.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { SETUP_CODE, startServer } from "./harness.mjs";
import { makeLogin, ORIGIN, PASSWORD, places, startStaging, watch } from "./staging-fixture.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }

const PAGES = { Diary: ORIGIN + "/", Orders: ORIGIN + "/orders", Rota: places.rota, Admin: places.admin, Wholesale: places.wholesale, Shop: places.shop, Emails: ORIGIN + "/staging/outbox", Logins: ORIGIN + "/staging/data" };
const SIZES = { phone: { width: 390, height: 844 }, "small phone": { width: 320, height: 640 }, iPad: { width: 820, height: 1180 }, desktop: { width: 1366, height: 900 } };
let site, browser;

before(async () => {
  site = await startStaging({ https: true });
  await site.open();
  // Already filled (test/staging-data.e2e.test.mjs fills it), so signing in opens the page asked for.
  await (await site.db()).prepare("INSERT INTO staging_seed (id, data) VALUES (1, ?)").bind(JSON.stringify({ phase: "done", unit: 1, total: 1, label: "Done", at: Date.now() })).run();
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
  const page = await context.newPage(), faults = watch(context);
  page.setDefaultTimeout(20_000);
  return { context, page, faults };
}
async function enter(page, password = PASSWORD) {
  await page.getByLabel("Username").fill("strangers");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}
async function signIn(page) {
  await page.goto(ORIGIN + "/");
  await enter(page);
  await marker(page).waitFor();
}
const marker = (page) => page.locator("#sc-staging");

test("the login opens the page asked for and covers every address, beside a live sign-in", async () => {
  const { context, page, faults } = await open();
  // A live sign-in on the same device: browsers send its cookie to staging too.
  await context.addCookies([{ name: "sfbb_session", value: "live-session", domain: ".staffstrangerscoffee.com", path: "/", secure: true, httpOnly: true }]);
  await page.goto(places.shop);
  await enter(page, makeLogin().password);
  await page.getByRole("alert").filter({ hasText: "That username or password isn't right." }).waitFor();
  await enter(page);
  await page.waitForURL(places.shop); await marker(page).waitFor();

  await page.goto(places.wholesale); await page.getByText("Fazenda Bom Jesus").first().waitFor(); await marker(page).waitFor();
  assert.equal(page.url(), places.wholesale, "staff get their preview of ordering");
  await page.goto(places.rota);
  await page.locator("#avatarBtn").getByText("SA").waitFor();
  for (const [link, url] of [["Diary", PAGES.Diary], ["Orders", PAGES.Orders], ["Admin", PAGES.Admin], ["Wholesale", PAGES.Wholesale], ["Shop", PAGES.Shop], ["Emails", PAGES.Emails], ["Logins", PAGES.Logins]]) {
    await marker(page).getByRole("link", { name: link, exact: true }).click();
    await page.waitForURL((address) => address.href.startsWith(url));
    assert.doesNotMatch(new URL(page.url()).pathname, /signin/, link);
    await marker(page).waitFor();
  }

  // Signing out ends staging's session and leaves the live one alone.
  await page.addInitScript(() => { window.WebSocket = class extends WebSocket { constructor(...a) { super(...a); this.addEventListener("open", () => { window.connected = true; }); } }; });
  await page.goto(ORIGIN + "/"); await page.waitForFunction(() => window.connected); // its live updates, so none is refused half-way through signing out
  await page.evaluate(() => { void window.SC.signOut(); }); // goes to the sign-in page by itself
  await page.waitForURL(ORIGIN + "/signin**");
  const cookies = await context.cookies();
  assert.equal(cookies.find((c) => c.name === "sfbb_session")?.value, "live-session");
  assert.deepEqual(cookies.filter((c) => c.name !== "sfbb_session" && !/^(?:__Host-)?dev_/.test(c.name)).map((c) => c.name), [], "only staging names");
  assert.equal(cookies.some((c) => c.name === "dev_sfbb_session"), false);
  assert.deepEqual(faults, []);
  await context.close();
});

test("nothing on the shop or ordering pages leads to a live address, once their scripts have run", async () => {
  const { context, page, faults } = await open();
  await page.goto(places.shop);
  await enter(page); await marker(page).waitFor();
  const live = /^https?:\/\/(?:[\w-]+\.)*(?:staff)?strangerscoffee\.(?:com|trade)(?:[:/?#]|$)/, ours = /^https:\/\/dev\.staffstrangerscoffee\.com(?:[/?#]|$)/;
  const seen = new Set(), queue = [places.shop, places.shop + "coffee/p/online-gift-card/", places.shop + "coffee/p/in-store-gift-card/", places.shop + "coffee/p/house-blend/", places.shop + "contact/", ORIGIN + "/wholesale/signin", ORIGIN + "/wholesale/terms", ORIGIN + "/wholesale/privacy"];
  while (queue.length) {
    const url = queue.shift();
    if (seen.has(url)) continue;
    seen.add(url);
    assert.equal((await page.goto(url, { waitUntil: "load" })).status(), 200, url);
    // The product pages say when they are drawn.
    await page.waitForFunction(() => !document.querySelector("[data-retail-product][aria-busy=true]"));
    const links = await page.evaluate(() => [...document.querySelectorAll("a[href], area[href], form[action]")].map((el) => el.href || el.action));
    assert.deepEqual(links.filter((link) => live.test(link) && !ours.test(link)), [], url);
    for (const link of links) {
      const { origin, pathname } = new URL(link, url);
      if (origin !== ORIGIN) continue;
      // A shop page's own links stay under /shop: only the yellow bar, and the way to ordering, lead elsewhere.
      assert.match(pathname, /^\/(?:|orders|rota\/|admin|wholesale\/.*|shop\/.*|staging\/\w+|consumer-auth\/.*)$/, `${link} on ${url}`);
      if (pathname.startsWith("/shop/")) queue.push(origin + pathname);
    }
  }
  assert.ok(seen.size > 28, `${seen.size} pages, each coffee's among them`);
  await page.goto(places.shop + "coffee/p/online-gift-card/");
  await page.locator(".retail-voucher-actions").getByRole("button", { name: "Gift cards aren’t sold on staging", disabled: true }).waitFor();
  assert.equal(await page.locator(".retail-voucher-actions a").count(), 1, "only the terms");
  assert.deepEqual(faults, []);
  await context.close();
});

/** Every request a page makes, with everything it carries, so the password can be looked for. */
function requests(context) {
  const sent = [];
  context.on("request", (request) => sent.push(request));
  return async () => Promise.all(sent.map(async (request) => ({ url: request.url(), method: request.method(),
    // A request cut off by the page moving on never gets the rest of its headers.
    headers: JSON.stringify(await Promise.race([request.allHeaders().catch(() => request.headers()), new Promise((done) => setTimeout(() => done(request.headers()), 2000))])), body: request.postData() })));
}
for (const [size, options] of Object.entries({ phone: { viewport: SIZES.phone, isMobile: true, hasTouch: true }, desktop: { viewport: SIZES.desktop } })) {
  for (const [name, url] of Object.entries(places)) test(`signing in at the ${name} address lands signed in: ${size}`, async () => {
    const { context, page, faults } = await open(options), sent = requests(context);
    await page.goto(url);
    await enter(page);
    await page.waitForURL(url); await marker(page).waitFor();
    // Signed in to the diary, rota and Admin from any of them.
    for (const at of [places.diary, places.rota, places.admin]) {
      await page.goto(at); await page.locator("#sc-session-shield[open]").waitFor({ state: "detached" }).catch(() => {});
      assert.equal(page.url().split("#")[0], at);
      const me = await page.evaluate(async () => (await fetch("/api/auth/me")).json());
      assert.deepEqual([me.user.name, me.user.role], ["Staging admin", "admin"]);
    }
    // The password went once, in the form, and stayed nowhere.
    const all = await sent(), post = all.filter((r) => r.url === ORIGIN + "/staging/door" && r.method === "POST");
    assert.equal(post.length, 1); assert.equal(new URLSearchParams(post[0].body).get("password"), PASSWORD);
    assert.ok(!JSON.stringify(all.filter((r) => r !== post[0])).includes(PASSWORD)); assert.ok(!JSON.stringify(await context.cookies()).includes(PASSWORD));
    assert.ok(!(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, history.state, document.referrer]))).includes(PASSWORD));
    assert.deepEqual(faults, []);
    await context.close();
  });
}

test("a link to one part of a page opens that part after the sign-in, a wrong password included", async () => {
  for (const [link, shown] of [[places.admin + "#payment-hub/invoices", "#payment-hub/invoices"], [places.wholesale + "?from=email#orders", "#orders"]]) {
    const { context, page, faults } = await open();
    await page.goto(link);
    await enter(page, makeLogin().password); await page.getByRole("alert").waitFor();
    await enter(page); await marker(page).waitFor();
    assert.equal(page.url(), link, shown);
    assert.deepEqual(faults, []);
    await context.close();
  }
});

test("without JavaScript the form still works, and a wrong password says so", async () => {
  const { context, page } = await open({ javaScriptEnabled: false });
  await page.goto(ORIGIN + "/orders");
  assert.equal(await page.getByRole("button", { name: "Show password" }).count(), 0);
  await enter(page, makeLogin().password);
  await page.getByRole("alert").getByText("That username or password isn't right.").waitFor();
  assert.equal(await page.getByLabel("Username").inputValue(), "strangers"); assert.equal(await page.getByLabel("Password", { exact: true }).inputValue(), "");
  await enter(page);
  await page.waitForURL(ORIGIN + "/orders");
  await context.close();
});

test("the password can be shown, and typed in capitals without its dashes", async () => {
  const { context, page, faults } = await open({ viewport: SIZES.phone, isMobile: true, hasTouch: true });
  await page.goto(places.rota);
  const box = page.getByLabel("Password", { exact: true });
  await page.getByLabel("Username").fill("Strangers"); await box.fill(PASSWORD.replaceAll("-", "").toUpperCase());
  await page.getByRole("button", { name: "Show password" }).click(); assert.equal(await box.getAttribute("type"), "text");
  await page.getByRole("button", { name: "Hide password" }).click(); assert.equal(await box.getAttribute("type"), "password");
  await page.getByRole("button", { name: "Show password" }).click();
  await box.press("Enter");
  await page.waitForURL(places.rota); await marker(page).waitFor();
  assert.deepEqual(faults, []);
  await context.close();
});

test("a device with only the door open signs in on the usual page, and is offered no setup or reset", async () => {
  const { context, page, faults } = await open({ viewport: SIZES.phone });
  await signIn(page);
  await page.goto("about:blank"); // an open page would notice and move by itself
  await page.context().clearCookies({ name: "dev_sfbb_session" });
  await page.goto(ORIGIN + "/"); await page.waitForURL(ORIGIN + "/signin**");
  await marker(page).waitFor(); await page.locator("#username").waitFor();
  assert.equal(await page.getByRole("button", { name: "Reset admin password" }).isVisible(), false);
  assert.equal(await page.getByText(/setup code/i).locator("visible=true").count(), 0);
  if (process.env.STAGING_SHOTS) await page.screenshot({ path: process.env.STAGING_SHOTS + "/staff-login-phone.png", fullPage: true });
  await page.locator("#username").fill("strangers"); await page.locator("#password").fill(PASSWORD.toUpperCase()); await page.locator("#password").press("Enter");
  await page.waitForURL(ORIGIN + "/");
  assert.deepEqual(faults, []);
  await context.close();
});

test("the closed page fits every screen, with every message it can show", async () => {
  for (const [size, viewport] of Object.entries(SIZES)) for (const colorScheme of ["light", "dark"]) {
    const { context, page, faults } = await open({ viewport, colorScheme });
    const look = async (name) => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 0, `${name} ${size}`);
      assert.ok(await page.evaluate(() => [...document.querySelectorAll("input:not([type=hidden]), button")].every((el) => el.getBoundingClientRect().height >= 44)), "easy to tap");
      if (process.env.STAGING_SHOTS) await page.screenshot({ path: `${process.env.STAGING_SHOTS}/${name}-${size.replace(" ", "-")}-${colorScheme}.png`, fullPage: true });
    };
    await page.goto(ORIGIN + "/"); await page.getByLabel("Username").waitFor(); await look("closed");
    await enter(page, "not-the-password"); await page.getByRole("alert").waitFor(); await look("wrong");
    assert.deepEqual(faults, []);
    await context.close();
  }
});

test("the live build's sign-in page still asks for the setup code, for both", async () => {
  const live = await startServer(), own = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  try {
    const context = await own.newContext({ viewport: SIZES.phone }), page = await context.newPage();
    const fill = async (id, value) => { await page.locator(id).fill(value); };
    await page.goto(live.base + "/signin");
    await fill("#sname", "Alex Example"); await fill("#spw", "alex-password-1"); await fill("#spw2", "alex-password-1");
    const create = page.getByRole("button", { name: "Create admin account" });
    await create.click(); await page.locator("#setup").getByText("Enter the setup code.").waitFor();
    await fill("#scode", PASSWORD); await create.click();
    await page.locator("#serr").getByText("That setup code isn't right. It's the secret saved in Cloudflare.").waitFor();
    await fill("#scode", SETUP_CODE); await create.click(); await page.waitForURL(live.base + "/admin**");
    await context.clearCookies();
    await page.goto(live.base + "/signin");
    await page.getByRole("button", { name: "Reset admin password" }).click();
    await fill("#ruser", "alex.example"); await fill("#rpw", "alex-password-2"); await fill("#rpw2", "alex-password-2");
    const reset = page.getByRole("button", { name: "Reset password and sign in" });
    await reset.click(); await page.locator("#recover").getByText("Enter the setup code.").waitFor();
    await page.locator("#recover").getByLabel("Setup code", { exact: true }).fill(SETUP_CODE); await reset.click();
    await page.waitForURL(live.base + "/admin**");
  } finally { await own.close(); await live.stop(); }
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
          apart: links.every((a) => { const box = a.getBoundingClientRect(), text = document.createRange(); text.selectNodeContents(strip.querySelector("strong")); const words = text.getBoundingClientRect(); return box.left >= words.right || box.top >= words.bottom - 0.5; }), linksIn: links.every((a) => { const box = a.getBoundingClientRect(); return box.top >= at.top && box.bottom <= at.bottom && box.right <= innerWidth; }), sideways: document.documentElement.scrollWidth - innerWidth,
          colours: [getComputedStyle(strip).color, getComputedStyle(strip).backgroundColor].join() };
      });
      const first = await look();
      assert.deepEqual([first.top, first.left, first.width], [0, 0, viewport.width], name);
      assert.ok(first.bottom <= 52, `${name}: ${first.bottom}px tall`);
      assert.deepEqual(first.over, [], name); assert.equal(first.linksIn, true, name + " links"); assert.equal(first.apart, true, name + " links over the words"); assert.ok(first.sideways <= 0, name + " scrolls sideways");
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
  await page.goto(places.admin);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.shopOrigin), ORIGIN + "/shop");
  assert.equal(await page.evaluate(async () => (await import("/api/admin/consumer/editor/assets/editor-model.js")).shopOrigin), ORIGIN);
  await page.goto(places.shop);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.shopBase), "/shop");
  const reply = await page.evaluate(async () => {
    const r = await fetch("/consumer-auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "sam@example.com", password: "made-up-password" }) });
    return { status: r.status, body: await r.json() };
  });
  assert.equal(reply.status, 503); assert.match(reply.body.message, /[Tt]ry again/);
  await context.close();
});
