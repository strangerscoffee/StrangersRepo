import { openWholesaleSetting } from "./admin-workspace-helpers.mjs";
// The announcement bar in a browser: an admin writes it in Admin Settings → Wholesale announcement (with a preview);
// the customer sees it at the top of the ordering page, can close it (it stays closed after a reload), and a new
// message shows again. On a phone and an iPad, light and dark. Needs Playwright with Chromium.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }
let srv, b, ADMIN, A;
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  assert.ok(r.ok, `${method} ${path}: ${r.status} ${text}`);
  return { body: data, cookie: cookieOf(r) };
}
async function page(cookie, viewport, isMobile, scheme) {
  const ctx = await b.newContext({ viewport, isMobile, hasTouch: isMobile, colorScheme: scheme });
  const [n, v] = cookie.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
  const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
  return { ctx, p, errors };
}
before(async () => {
  srv = await startServer({ writeLimit: 4000 });
  b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const credentials = { username: "lune.cafe", password: "lune-cafe-password" };
  await call("POST", "/api/wholesale/auth/register", { address: "1 Test Street, Norwich", postcode: "NR1 1AA", ...credentials, business: "Café Lune", contact: "Mia", email: "mia@lune.example" }, null);
  const account = (await call("GET", "/api/admin/wholesale")).body.accounts.find((r) => r.username === credentials.username);
  await call("PUT", `/api/admin/wholesale/customers/${account.customerId}/account`, { username: credentials.username, ifVersion: account.version, active: true, approvalStatus: "approved" });
  A = (await call("POST", "/api/wholesale/auth/login", credentials, null)).cookie;
});
after(async () => { await b?.close(); await srv?.stop(); });

for (const [name, viewport, isMobile] of [["phone", { width: 390, height: 844 }, true], ["iPad", { width: 1180, height: 820 }, false]]) for (const scheme of ["light", "dark"]) {
  test(`announcement: an admin writes it, the customer sees and closes it, on a ${name} (${scheme})`, async () => {
    const title = `Christmas dispatch dates (${name} ${scheme})`;
    const admin = await page(ADMIN, viewport, isMobile, scheme);
    await admin.p.goto(srv.base + "/admin#wholesale");
    await openWholesaleSetting(admin.p, "announcement", "wh-announcement");
    await admin.p.locator("#wAnnForm").waitFor();
    await admin.p.locator("#wAnnOn").check();
    await admin.p.locator("#wAnnTitle").fill(title);
    await admin.p.locator("#wAnnMessage").fill("Last dispatch before Christmas: Friday 19 December.\nWe reopen on Monday 5 January.");
    await admin.p.locator('input[name="wAnnTone"][value="important"]').check();
    assert.match(await admin.p.locator("#wAnnPreview").innerText(), /Christmas dispatch dates[\s\S]*Friday 19 December/);
    assert.equal(await admin.p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    if (process.env.SHOT_DIR) await admin.p.screenshot({ path: `${process.env.SHOT_DIR}/ann-admin-${name}-${scheme}.png` });
    await admin.p.locator('#sheet [data-sheet="save"]').click();
    await admin.p.locator("#wAnnForm").waitFor({ state: "detached" });
    assert.deepEqual(admin.errors, []);
    await admin.ctx.close();

    const c = await page(A, viewport, isMobile, scheme);
    await c.p.goto(srv.base + "/wholesale/"); await c.p.locator(".product-card").first().waitFor();
    const bar = c.p.locator("#announcement");
    await bar.waitFor();
    assert.match(await bar.innerText(), new RegExp(`${title.replace(/[()]/g, "\\$&")}[\\s\\S]*Friday 19 December\\.\\nWe reopen`));
    assert.equal(await bar.evaluate((n) => n.classList.contains("important")), true);
    assert.equal(await c.p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    if (process.env.SHOT_DIR) await c.p.screenshot({ path: `${process.env.SHOT_DIR}/ann-customer-${name}-${scheme}.png` });
    await c.p.locator("#announcement-close").click();
    assert.equal(await bar.isHidden(), true);
    await c.p.reload(); await c.p.locator(".product-card").first().waitFor();
    assert.equal(await bar.isHidden(), true, "stays closed on this device");
    // A new message shows again.
    const current = (await call("GET", "/api/admin/wholesale/announcement")).body;
    await call("PUT", "/api/admin/wholesale/announcement", { ifVersion: current.version, enabled: true, title: "", message: "Closed on Boxing Day.", tone: "info" });
    await c.p.reload(); await c.p.locator(".product-card").first().waitFor();
    await bar.waitFor();
    assert.equal((await bar.innerText()).trim().replace(/\s*×$/, ""), "Closed on Boxing Day.");
    assert.deepEqual(c.errors, []);
    await c.ctx.close();
  });
}

for (const [name, viewport, isMobile] of [["phone", { width: 390, height: 844 }, true], ["desktop", { width: 1440, height: 900 }, false]]) {
  test(`announcement: a pending save leaves a reopened editor alone on ${name}`, async () => {
    const { ctx, p, errors } = await page(ADMIN, viewport, isMobile, "light");
    const endpoint = "/api/admin/wholesale/announcement";
    const pending = Promise.withResolvers();
    const release = Promise.withResolvers();
    try {
      await p.goto(srv.base + "/admin#wholesale");
      await openWholesaleSetting(p, "announcement", "wh-announcement");
      await p.locator("#wAnnMessage").fill("The first edit was submitted.");
      await p.route("**" + endpoint, async route => {
        if (route.request().method() !== "PUT") return route.continue();
        const response = await route.fetch();
        pending.resolve();
        await release.promise;
        await route.fulfill({ response });
      });
      await p.locator('#sheet [data-sheet="save"]').click();
      await pending.promise;
      await p.getByRole("button", { name: "Close", exact: true }).click();
      await p.getByRole("button", { name: "Edit announcement", exact: true }).click();
      const message = p.locator("#wAnnMessage");
      await message.fill("The reopened editor has a new draft.");
      const reply = p.waitForResponse(response => response.url().endsWith(endpoint) && response.request().method() === "PUT");
      release.resolve();
      const response = await reply;
      assert.equal(response.status(), 200);
      await response.finished();
      await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await message.isVisible(), true, "the old save cannot close the reopened editor");
      assert.equal(await message.inputValue(), "The reopened editor has a new draft.");
      assert.equal(await message.evaluate(node => document.activeElement === node), true);
      assert.deepEqual(errors, []);
    } finally {
      release.resolve();
      await ctx.close();
    }
  });
}

test("announcement: edits made during a save remain in the current draft", async () => {
  const { ctx, p, errors } = await page(ADMIN, { width: 390, height: 844 }, true, "light");
  const endpoint = "/api/admin/wholesale/announcement";
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    await p.goto(srv.base + "/admin#wholesale");
    await openWholesaleSetting(p, "announcement", "wh-announcement");
    const message = p.locator("#wAnnMessage");
    const save = p.locator('#sheet [data-sheet="save"]');
    await message.fill("Submitted draft.");
    await p.route("**" + endpoint, async route => {
      if (route.request().method() !== "PUT") return route.continue();
      const response = await route.fetch();
      pending.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    await save.click();
    await pending.promise;
    await message.fill("More edits while saving.");
    await message.evaluate(node => node.setSelectionRange(5, 10));
    release.resolve();
    await p.getByText("Submitted announcement saved. Your newer edits are still open.").waitFor();
    assert.equal(await message.inputValue(), "More edits while saving.");
    assert.deepEqual(await message.evaluate(node => [document.activeElement === node, node.selectionStart, node.selectionEnd]), [true, 5, 10]);
    assert.equal((await call("GET", endpoint)).body.message, "Submitted draft.");
    await save.click();
    await message.waitFor({ state: "detached" });
    assert.equal((await call("GET", endpoint)).body.message, "More edits while saving.");
    assert.deepEqual(errors, []);
  } finally {
    release.resolve();
    await ctx.close();
  }
});

test("announcement: conflict keeps the draft and shows the latest saved settings before retry", async () => {
  const { ctx, p, errors } = await page(ADMIN, { width: 390, height: 844 }, true, "light");
  const endpoint = "/api/admin/wholesale/announcement";
  try {
    await p.goto(srv.base + "/admin#wholesale");
    await openWholesaleSetting(p, "announcement", "wh-announcement");
    const message = p.locator("#wAnnMessage");
    const save = p.locator('#sheet [data-sheet="save"]');
    await message.fill("My local draft.");
    const second = (await call("POST", "/api/auth/login", { username: "owner", password: "owner-password" }, null)).cookie;
    const { body: current } = await call("GET", endpoint, undefined, second);
    const latestTitle = "Dispatch dates: https://strangerscoffee.co.uk/wholesale/christmas-dispatch-2026";
    const latestMessage = "Our last dispatch before Christmas is Monday 21 December. Orders received after noon will be packed when the roastery reopens.\n" +
      "Local courier collections continue until 22 December. If your regular delivery falls outside those dates, please contact the wholesale team to arrange a collection slot.";
    await call("PUT", endpoint, {
      ifVersion: current.version, enabled: true, title: latestTitle,
      message: latestMessage, tone: "important", from: "2026-12-21", until: "2026-12-22",
    }, second);

    await p.route("**" + endpoint, route => route.request().method() === "GET" ? route.abort() : route.continue());
    await save.click();
    await p.getByText(/couldn’t load the latest version/).waitFor();
    assert.equal(await message.inputValue(), "My local draft.");
    assert.equal(await save.innerText(), "Save");
    assert.equal(await p.locator("#wAnnLatest").isHidden(), true);
    await p.unroute("**" + endpoint);

    await save.click();
    await p.getByRole("heading", { name: "Latest saved announcement" }).waitFor();
    const latest = p.locator("#wAnnLatest");
    assert.match(await latest.innerText(), /On · Important · 21 Dec 2026 to 22 Dec 2026/);
    assert.equal(await latest.locator("strong").innerText(), latestTitle);
    assert.equal(await latest.locator(".w-ann-preview p").innerText(), latestMessage);
    assert.equal(await latest.evaluate(node => node.scrollWidth <= node.clientWidth), true);
    assert.equal(await message.inputValue(), "My local draft.");
    assert.equal((await call("GET", endpoint)).body.message, latestMessage);
    await p.getByRole("button", { name: "Save my draft" }).click();
    await message.waitFor({ state: "detached" });
    assert.equal((await call("GET", endpoint)).body.message, "My local draft.");
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
  }
});

test("announcement: a late opening response respects a newer account menu visit", async () => {
  const { ctx, p, errors } = await page(ADMIN, { width: 1440, height: 900 }, false, "light");
  const endpoint = "/api/admin/wholesale/announcement";
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    await p.goto(srv.base + "/admin#settings/announcement");
    const edit = p.getByRole("button", { name: "Edit announcement", exact: true });
    await edit.waitFor();
    await p.route("**" + endpoint, async route => {
      const response = await route.fetch();
      pending.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    await edit.click();
    await pending.promise;
    const account = p.locator("#meBtn:visible, #whoBtn:visible").first();
    await account.click();
    await p.getByRole("button", { name: "Close account menu" }).click();
    const reply = p.waitForResponse(response => response.url().endsWith(endpoint));
    release.resolve();
    await (await reply).finished();
    await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await p.locator("#wAnnForm").isHidden(), true);
    assert.equal(await account.evaluate(node => document.activeElement === node), true);
    assert.deepEqual(errors, []);
  } finally {
    release.resolve();
    await ctx.close();
  }
});
