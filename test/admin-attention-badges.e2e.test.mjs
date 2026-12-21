// Attention bubbles in Admin (the owner's request, 21 Dec 2026): a count beside Today for everything in Needs
// attention, and beside Payment Hub for the invoice items among them (on phones and iPads, Today in the tab bar and
// Payment Hub in More). Counted from the same list the Today page shows. The overview's figures are adjusted in the
// browser so every kind of item is present without setting up QuickBooks: one held automatic invoice, overdue
// invoices and a wholesale application (not about invoices). On a phone, an iPad and a desktop, light and dark.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
let srv, browser, ADMIN;
const cookieOf = (r) => (r.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  return { status: r.status, body: data, cookie: cookieOf(r), text };
}

before(async () => {
  srv = await startServer({ writeLimit: 5000 });
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Badge Admin", username: "owner", password: "owner-password-1", code: SETUP_CODE }, null)).cookie;
});
after(async () => { await browser?.close(); await srv?.stop(); });

async function withAttention(page, extra) {
  await page.route("**/api/admin/overview", async (route) => {
    const response = await route.fetch({ headers: { ...route.request().headers(), "if-none-match": "" } });
    const d = await response.json();
    extra(d);
    await route.fulfill({ status: 200, contentType: "application/json", headers: { "cache-control": "no-store" }, body: JSON.stringify(d) });
  });
}
const busy = (d) => {
  d.daily.pendingAccounts = 1;
  d.daily.invoices.overdueCount = 2;
  d.daily.invoices.overduePence = 12345;
  d.attention.push({ id: "auto-invoice:WS-TEST", title: "Craig Palin's invoice needs attention", detail: "The QuickBooks customer billing address differs.", icon: "warn", tone: "warn", action: { href: "#payment-hub?tool=automatic" } });
};

for (const [device, viewport] of [["phone", { width: 390, height: 844 }], ["ipad", { width: 820, height: 1180 }], ["desktop", { width: 1280, height: 900 }]]) for (const colorScheme of ["light", "dark"]) {
  test(`attention bubbles ${device} ${colorScheme}`, { timeout: 120000 }, async () => {
    const c = await browser.newContext({ viewport, colorScheme });
    const [name, value] = ADMIN.split("="); await c.addCookies([{ name, value, url: srv.base }]);
    const p = await c.newPage(), errors = []; p.on("pageerror", (e) => errors.push(e.message));
    await withAttention(p, busy);
    try {
      await p.goto(srv.base + "/admin");
      await p.locator("#ov-priority-count").waitFor();
      const shown = Number((await p.locator("#ov-priority-count").innerText()).trim());
      assert.ok(shown >= 3, "a held invoice, overdue invoices and a wholesale application, besides a new site's own jobs");
      const titles = await p.locator("#ov-priority-content .ov-copy > b").allInnerTexts();
      const invoices = titles.filter((t) => /invoice/i.test(t)).length;
      assert.ok(invoices >= 2 && titles.includes("Wholesale applications"));
      const desktop = viewport.width >= 1024;
      const today = desktop ? p.locator('#sideNav [data-go="overview"] .badge') : p.locator('#tabBar [data-go="overview"] .badge');
      await today.waitFor();
      assert.equal((await today.innerText()).trim(), String(shown), "Today counts everything in Needs attention");
      assert.match(await today.getAttribute("aria-label"), new RegExp(`${shown} items needing attention`));
      if (desktop) {
        const hub = p.locator('#sideNav [data-go="payment-hub"] .badge');
        await hub.waitFor();
        assert.equal((await hub.innerText()).trim(), String(invoices), "Payment Hub counts only the invoice items");
      } else {
        const menu = p.locator('#adminMenu[data-go="more"] .badge');
        await menu.waitFor();
        assert.equal((await menu.innerText()).trim(), String(invoices));
        await p.locator('#adminMenu[data-go="more"]').click();
        assert.equal((await p.locator('.more-link[data-go="payment-hub"] .badge').innerText()).trim(), String(invoices));
      }
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
      if (process.env.WHOLESALE_SCREENSHOT_DIR) await p.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/attention-${device}-${colorScheme}.png` });

      // The added items dealt with: the counts drop by them.
      await p.unroute("**/api/admin/overview");
      await withAttention(p, () => {});
      await p.goto(srv.base + "/admin#overview");
      await p.reload();
      await p.locator("#ov-priority-count").waitFor();
      await p.waitForFunction((n) => Number(document.querySelector("#ov-priority-count")?.textContent) === n, shown - 3);
      await p.waitForFunction(([sel, n]) => (Number(document.querySelector(sel)?.textContent) || 0) === n,
        [desktop ? '#sideNav [data-go="payment-hub"] .badge' : '#adminMenu[data-go="more"] .badge', invoices - 2]);
      await p.waitForFunction(([sel, n]) => (Number(document.querySelector(sel)?.textContent) || 0) === n,
        [desktop ? '#sideNav [data-go="overview"] .badge' : '#tabBar [data-go="overview"] .badge', shown - 3]);
      assert.deepEqual(errors, []);
    } finally { await c.close(); }
  });
}
