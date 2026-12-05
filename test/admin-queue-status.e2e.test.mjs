import { selectWholesaleSection } from "./admin-workspace-helpers.mjs";
// Admin → Wholesale → Orders: a long Royal Mail stage fits the queue's Status column (the owner's report, 5 Dec 2026:
// "Awaiting Royal Mail scan" was cut off, then on phones too). The column, and the phone list, show "Awaiting scan"
// with the full name for screen readers and on hover; the order preview keeps the full name. Desktop widths, an iPad
// and phones, light and dark.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startServer, SETUP_CODE } from "./harness.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = await import("playwright")); }
let srv, b, ADMIN, BUYER, id;
const cookieOf = (r) => (r.headers.getSetCookie().find((v) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(v)) || "").split(";")[0];
async function call(method, path, body, cookie = ADMIN) {
  const r = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch {}
  assert.ok(r.ok, `${method} ${path}: ${r.status} ${text}`);
  return { body: data, cookie: cookieOf(r) };
}
before(async () => {
  srv = await startServer({ writeLimit: 4000 });
  b = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  ADMIN = (await call("POST", "/api/auth/setup", { name: "Admin", username: "owner", password: "owner-password", code: SETUP_CODE }, null)).cookie;
  const c = (await call("POST", "/api/admin/wholesale/customers", { business: "Old School Coffee", contact: "Ola", email: "ola@oldschool.example", address: "1 Elm Hill", postcode: "NR3 1HN", status: "Active" })).body.customer;
  const account = (await call("POST", `/api/admin/wholesale/customers/${c.id}/account`, { username: "oldschool" })).body;
  BUYER = (await call("POST", "/api/wholesale/auth/change-password", { username: "oldschool", password: account.temporaryPassword, newPassword: "oldschool-own-password" }, null)).cookie;
  const session = (await call("GET", "/api/wholesale/session", undefined, BUYER)).body;
  id = (await call("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 6, price: 1800 }], delivery: "Roastery collection", reference: "", customerVersion: session.customer.version }, BUYER)).body.order.id;
});
after(async () => { await b?.close(); await srv?.stop(); });

// The queue shows a Ready order at its Royal Mail tracking stage (the stage itself comes from the dispatch queue).
async function withTrackingStage(page) {
  await page.route(/\/api\/admin\/wholesale\/orders(\?|$)/, async (route) => {
    const res = await route.fetch(); const body = await res.json();
    for (const row of body.orders || []) if (row.id === id) Object.assign(row, { status: "Ready",
      dispatchStep: { version: row.version, stage: "tracking", stageLabel: "Awaiting Royal Mail scan", action: "shipping", actionLabel: "View tracking", reason: "" } });
    await route.fulfill({ response: res, json: body });
  });
}

for (const [screen, viewport] of [["desktop", { width: 1366, height: 860 }], ["desktop", { width: 1440, height: 900 }], ["wide desktop", { width: 1680, height: 1000 }]]) for (const scheme of ["light", "dark"]) {
  test(`queue Status fits "Awaiting scan" on a ${screen} ${viewport.width} (${scheme})`, async () => {
    const ctx = await b.newContext({ viewport, colorScheme: scheme });
    const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
    const p = await ctx.newPage(), errors = []; p.on("pageerror", (e) => errors.push(String(e)));
    try {
      await withTrackingStage(p);
      await p.goto(srv.base + "/admin#wholesale");
      await selectWholesaleSection(p, "orders");
      const pill = p.locator(`[data-act="wh-order"][data-id="${id}"] .w-order-compact .pill`);
      await pill.waitFor();
      assert.equal((await pill.locator('[aria-hidden="true"]').textContent()).trim(), "Awaiting scan");
      assert.equal(await pill.getAttribute("title"), "Awaiting Royal Mail scan");
      assert.equal((await pill.locator(".sc-sr-only").textContent()).trim(), "Awaiting Royal Mail scan");
      // Nothing cut off: the pill's text fits inside it, and the pill inside its row.
      const fit = await pill.evaluate((el) => { const r = el.getBoundingClientRect(), row = el.closest(".w-order").getBoundingClientRect(), shown = el.querySelector('[aria-hidden="true"]');
        return { inside: shown.scrollWidth <= el.clientWidth + 1 && r.right <= row.right + 1 }; });
      assert.deepEqual(fit, { inside: true });
      // One line, and the row's columns fit the row (nothing pushed out at either side).
      const row = await p.locator(`[data-act="wh-order"][data-id="${id}"]`).evaluate((btn) => { const c = btn.querySelector(".w-order-compact"), pillEl = c.querySelector(".pill");
        const b = btn.getBoundingClientRect(), r = c.getBoundingClientRect();
        return { oneLine: pillEl.getBoundingClientRect().height < 30, fits: c.scrollWidth <= c.clientWidth + 1 && r.left >= b.left - 1 && r.right <= b.right + 1 }; });
      assert.deepEqual(row, { oneLine: true, fits: true });
      // The row keeps its inset: the customer's name doesn't touch the row's edge.
      const inset = await p.locator(`[data-act="wh-order"][data-id="${id}"]`).evaluate((btn) => btn.querySelector(".w-order-customer").getBoundingClientRect().left - btn.getBoundingClientRect().left);
      assert.ok(inset >= 10, `customer column inset ${inset}px`);
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/queue-status-${viewport.width}-${scheme}.png` });
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  });
}

for (const [label, viewport, scheme] of [["phone", { width: 390, height: 844 }, "light"], ["phone", { width: 390, height: 844 }, "dark"], ["small phone", { width: 320, height: 640 }, "dark"], ["iPad", { width: 820, height: 1180 }, "light"]]) test(`${label} order list fits the stage name (${viewport.width}, ${scheme})`, async () => {
  const ctx = await b.newContext({ viewport, isMobile: viewport.width < 800, hasTouch: true, colorScheme: scheme });
  const [n, v] = ADMIN.split("="); await ctx.addCookies([{ name: n, value: v, url: srv.base }]);
  const p = await ctx.newPage();
  try {
    await withTrackingStage(p);
    await p.goto(srv.base + "/admin#wholesale");
    await selectWholesaleSection(p, "orders");
    const pill = p.locator(`[data-act="wh-order"][data-id="${id}"] .end .pill`);
    await pill.waitFor();
    if (process.env.SHOT_DIR) await p.locator(`[data-act="wh-order"][data-id="${id}"]`).screenshot({ path: `${process.env.SHOT_DIR}/queue-phone-${viewport.width}-${scheme}.png` });
    // The short name, on one line, and nothing spills out of the order's row (the owner's report, 5 Dec 2026).
    assert.equal((await pill.locator('[aria-hidden="true"]').textContent()).trim(), "Awaiting scan");
    assert.equal((await pill.locator(".sc-sr-only").textContent()).trim(), "Awaiting Royal Mail scan");
    const fit = await p.locator(`[data-act="wh-order"][data-id="${id}"]`).evaluate((row) => { const r = row.getBoundingClientRect(), end = row.querySelector(".end"), pillEl = end.querySelector(".pill");
      const within = [...end.children].every((c) => { const b = c.getBoundingClientRect(); return b.width === 0 || (b.left >= r.left - 1 && b.right <= r.right + 1); });
      return { within, oneLine: pillEl.getBoundingClientRect().height < 30, endWidth: end.getBoundingClientRect().width <= r.width * 0.45 }; });
    assert.deepEqual(fit, { within: true, oneLine: true, endWidth: true });
  } finally { await ctx.close(); }
});
