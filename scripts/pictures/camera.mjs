// Takes the pictures. A page is photographed only once it has stopped changing: its requests are answered, its fonts
// and photos are in, nothing says it's busy, no passing message is showing, and two pictures in a row are the same,
// byte for byte. A page that never settles is saved anyway and reported as unsteady.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { PICTURE_TIME } from "./clock.mjs";
import { HOSTS } from "./site.mjs";
import { pictureName, SIZES } from "./pages.mjs";

const TALLEST = 9000; // px: a very long page is cut here, so a picture stays quick to compare
const HOST_OF = { wholesale: "wholesale", shop: "shop", orders: "diary", rota: "rota", diary: "diary", staff: "diary", admin: "admin" };

export const openBrowser = () => chromium.launch({
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  // British dates in date boxes, and the same letters and edges on every run, whatever the screen or graphics card.
  args: ["--lang=en-GB", "--font-render-hinting=none", "--disable-lcd-text", "--disable-partial-raster", "--disable-skia-runtime-opts", "--force-color-profile=srgb", "--hide-scrollbars"],
});

const SHOPPER = {
  identity: { name: "Robin Sample", email: "robin@example.test" }, profileSession: "a".repeat(64),
  profile: { name: "Robin Sample", email: "robin@example.test", phone: "01603 000000", address: "10 Sample Street", town: "Norwich", postcode: "NR1 1AA", method: "delivery", cafe: "pottergate" },
  orders: [],
};

async function openContext(browser, site, page, size, mode, faults) {
  const context = await browser.newContext({ ...SIZES[size], colorScheme: mode, reducedMotion: "reduce", serviceWorkers: "block", locale: "en-GB", timezoneId: "Europe/London", deviceScaleFactor: 1 });
  await context.clock.setFixedTime(PICTURE_TIME);
  const hosts = Object.values(HOSTS);
  if (page.who) {
    const cookie = page.who === "buyer" ? site.buyer : site.people[page.who].session;
    const [name, value] = [cookie.slice(0, cookie.indexOf("=")), cookie.slice(cookie.indexOf("=") + 1)];
    const urls = page.who === "buyer" ? [HOSTS.wholesale] : [HOSTS.diary, HOSTS.rota, HOSTS.admin];
    await context.addCookies(urls.map((url) => ({ name, value, url, httpOnly: true, secure: true, sameSite: "Lax" })));
  }
  await context.addInitScript(({ cart, shop }) => {
    let n = 20261110; // Math.random, the same each time
    Math.random = () => { n = n + 0x6D2B79F5 | 0; let t = Math.imul(n ^ n >>> 15, 1 | n); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
    // No movement at all: anything that would fade or slide is at its end at once.
    const still = new CSSStyleSheet();
    still.replaceSync("*, *::before, *::after, *::backdrop { animation-duration: 0s !important; animation-delay: 0s !important; animation-iteration-count: 1 !important; transition: none !important; scroll-behavior: auto !important; }");
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, still];
    if (cart) localStorage.setItem("strangers-coffee-proposal.cart.v1", JSON.stringify(cart));
    // The shop draws its bags and scenes as they scroll into view. Tell it everything is in view, so every picture has
    // all of them, however quickly the page was scrolled.
    if (shop) window.IntersectionObserver = class {
      constructor(callback) { this.callback = callback; this.targets = new Set(); this.root = null; this.rootMargin = "0px"; this.thresholds = [0]; }
      observe(target) {
        if (this.targets.has(target)) return;
        this.targets.add(target);
        requestAnimationFrame(() => {
          if (!this.targets.has(target)) return;
          const box = target.getBoundingClientRect();
          this.callback([{ target, isIntersecting: true, intersectionRatio: 1, boundingClientRect: box, intersectionRect: box, rootBounds: null, time: performance.now() }], this);
        });
      }
      unobserve(target) { this.targets.delete(target); }
      disconnect() { this.targets.clear(); }
      takeRecords() { return []; }
    };
  }, { cart: page.cart, shop: page.site === "shop" });
  // The live connection stays open and silent, so no page says it's offline or starts asking every few seconds.
  await context.routeWebSocket("**/*", () => {});
  const traffic = { open: 0, count: 0, last: Date.now() };
  await site.routeBrowser(context, async (route) => {
    const request = route.request(), url = new URL(request.url());
    if (!hosts.includes(url.origin)) return route.abort("blockedbyclient");
    if (url.pathname === "/api/errors") { faults.push("reported an error: " + (request.postData() || "").slice(0, 300)); return route.fulfill({ json: { ok: true } }); }
    if (page.shopper && url.pathname === "/api/account") return route.fulfill({ json: SHOPPER });
    traffic.open++; traffic.count++;
    try {
      const body = request.postDataBuffer();
      const response = await site.runtime.dispatchFetch(url.href, { method: request.method(), headers: await request.allHeaders(), ...(body ? { body } : {}), redirect: "manual" });
      const headers = Object.fromEntries(response.headers);
      delete headers["content-length"]; delete headers["content-encoding"];
      let content = Buffer.from(await response.arrayBuffer());
      if (page.shopper && /html/.test(headers["content-type"] || "")) content = Buffer.from(content.toString().replace("<body", "<body data-retail-signed-in"));
      if (response.status >= 500) faults.push(`${response.status} from ${url.pathname}`);
      await route.fulfill({ status: response.status, headers, body: content });
    } finally { traffic.open--; traffic.last = Date.now(); }
  });
  return { context, traffic };
}

async function settle(tab, traffic, limit = 20000) {
  const start = Date.now();
  const quiet = async () => traffic.open === 0 && Date.now() - traffic.last > 350 && await tab.evaluate((patient) => {
    const seen = (node) => node.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false;
    // A passing message clears itself after a few seconds. Some pages only fade theirs out, so don't wait for ever.
    const message = document.getElementById("toast");
    return !(patient && message?.textContent.trim()) && document.readyState === "complete" && document.fonts.status === "loaded"
      && ![...document.querySelectorAll('[aria-busy="true"]')].some(seen) && [...document.images].every((image) => image.complete || image.loading === "lazy");
  }, Date.now() - start < 5000).catch(() => false);
  while (Date.now() - start < limit) {
    if (await quiet()) return true;
    await tab.waitForTimeout(60);
  }
  return false;
}

// Photos further down the page load only when they come near the screen, so go down it once and back.
async function seeWholePage(tab) {
  await tab.evaluate(async (tallest) => {
    for (const image of document.images) image.loading = "eager";
    const height = Math.min(document.documentElement.scrollHeight, tallest);
    for (let y = 0; y < height; y += innerHeight) { scrollTo(0, y); await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))); }
    scrollTo(0, 0);
    await Promise.all([...document.images].map((image) => image.decode().catch(() => {})));
    await document.fonts.ready;
  }, TALLEST);
}

// Show the whole page at once by making the screen as tall as it is. (The browser's own whole-page screenshot does the
// same for an instant each time, which sets some pages reloading halfway through the picture.)
async function openOut(tab, traffic, width) {
  let tall = 0;
  for (let twice = 0; twice < 2; twice++) { // a page may grow once more when it has more room
    const height = Math.min(TALLEST, await tab.evaluate(() => Math.max(innerHeight, document.documentElement.scrollHeight)));
    if (height <= tall) break;
    tall = height;
    await tab.setViewportSize({ width, height });
    await settle(tab, traffic);
  }
}
// The browser places raised and sticky parts using what's left of their earlier positions, so a line can land one pixel
// away depending on how quickly the page loaded. Laying the page out afresh, where it now stands, always lands the same.
async function layOutAfresh(tab) {
  await tab.evaluate(async () => {
    const root = document.documentElement, display = root.style.display;
    root.style.display = "none";
    root.getBoundingClientRect(); // laid out as nothing, all within one step, so the page itself never notices
    root.style.display = display;
    root.getBoundingClientRect();
    for (let n = 0; n < 3; n++) await new Promise((done) => requestAnimationFrame(done));
  });
}
const photograph = (tab) => tab.screenshot({ animations: "disabled", caret: "hide", scale: "css", timeout: 45000 });

/** One picture. Returns { name, steady, faults } and saves <name>.png in the folder. */
export async function takePicture(browser, site, page, size, mode, folder) {
  const name = pictureName(page, size, mode), faults = [];
  const { context, traffic } = await openContext(browser, site, page, size, mode, faults);
  try {
    const tab = await context.newPage();
    tab.setDefaultTimeout(20000);
    tab.on("pageerror", (error) => faults.push("script error: " + error.message));
    await tab.goto(HOSTS[page.host || HOST_OF[page.site]] + page.path);
    let steady = false;
    try {
      await tab.locator(page.ready).first().waitFor();
      await settle(tab, traffic);
      if (page.steps) await page.steps(tab);
    } catch (error) { faults.push("didn't open as expected: " + error.message.split("\n")[0]); }
    if (!page.popup) await seeWholePage(tab);
    await settle(tab, traffic);
    if (!page.popup) await openOut(tab, traffic, SIZES[size].viewport.width);
    if (!await settle(tab, traffic)) faults.push("was still loading");
    let picture;
    for (let tries = 0; tries < 7 && !steady; tries++) {
      if (tries) await settle(tab, traffic, 5000);
      const asked = traffic.count;
      await layOutAfresh(tab);
      picture = await photograph(tab);
      await tab.waitForTimeout(150 + tries * 200);
      // A page can start refreshing itself between the two, so they only count if it asked for nothing meanwhile.
      steady = (await photograph(tab)).equals(picture) && traffic.count === asked;
    }
    await writeFile(join(folder, name + ".png"), picture);
    return { name, steady, faults };
  } finally { await context.close(); }
}
