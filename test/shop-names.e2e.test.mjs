// Every shop page is rearranged (sections reordered, everything wrapped in new elements, tags changed, new places put
// first), then designs saved before places had names must show in full: in the editor's preview and once published.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { firstName } from "../public/consumer-preview/assets/editor-names.js";
import { PAGES as PAGES_TODAY } from "../public/consumer-preview/assets/editor-model.js";
import { admin, editorPath, openLocalBrowser, retail, startEditorFixture } from "./editor-integration-fixture.mjs";
import { editsFor, filedTheOldWay, rearrangedProject, savedRows, savedRowsPlugin, viewsWithNoSample } from "./shop-names-fixture.mjs";

let browser, project, fixture, rows, PAGES, namedDocument;
before(async () => {
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  project = await rearrangedProject(browser);
  ({ PAGES, namedDocument } = await import(pathToFileURL(join(project.root, "public/consumer-preview/assets/editor-model.js"))));
  fixture = await startEditorFixture({ root: project.root, buildOptions: { plugins: [savedRowsPlugin] } });
  rows = await savedRows(fixture);
});
after(async () => {
  await browser?.close();
  await fixture?.stop();
  await project?.remove();
});

const states = { finder: ["brew", "taste", "match"], cart: ["items", "empty"], account: ["login", "register", "forgot", "reset", "setup", "orders", "details"],
  checkout: ["delivery", "collection", "express", "review", "processing", "recovery", "confirmation", "empty"] };
const scopes = Object.keys(PAGES_TODAY).filter(key => key !== "shared");
const design = () => ({ schema: 1, theme: "heritage", pages: Object.fromEntries(Object.keys(PAGES_TODAY).map(key =>
  [key, { fields: filedTheOldWay(key, editsFor(key)) }])) });
/** What today's names have become in the rearranged copy: one was renamed there and one retired. */
const renamed = { "about intro-text": "opening-words", "contact contact-text": null };

/** Reads every place an edit was saved for, and says which show something else. */
async function wrongPlaces(page, keys, covered) {
  const expected = keys.flatMap(key => Object.entries(editsFor(key)).flatMap(([id, value]) => {
    const now = renamed[`${key} ${id}`];
    if (now === null) return [];
    const field = PAGES[key].fields.find(field => field.id === (now ?? id));
    assert.ok(field, key + "." + id);
    return [{ key: `${key} ${id}`, kind: field.kind, selector: field.selector, value: value.replace(/^asset:/, "/assets/") }];
  }));
  const result = await page.evaluate(expected => {
    const flat = text => text.replace(/\s+/g, " ").trim();
    return expected.map(({ key, kind, selector, value }) => {
      const nodes = [...document.querySelectorAll(selector)];
      const shown = nodes.map(node => kind === "text" ? node.textContent : node.getAttribute({ link: "href", image: "src", alt: "alt" }[kind]) ?? "");
      return { key, seen: nodes.length, wrong: shown.filter(text => kind === "text" ? !flat(text).includes(flat(value)) : kind === "image" ? !text.endsWith(value) : text !== value) };
    });
  }, expected);
  for (const { key, seen } of result) if (seen) covered.add(key);
  return result.filter(item => item.wrong.length).map(({ key, wrong }) => ({ key, wrong: wrong.map(text => text.slice(0, 90)) }));
}
/** Labels the editor offers on gifts whose pages have no such choice. They never had a place, before names or since. */
const neverDrawn = ["product:roasters-tasting-flight grind-label", "product:strangers-coffee-tea-towel size-label", "product:strangers-coffee-tea-towel grind-label"];
const sameApartFrom = (covered, missing) => assert.deepEqual(
  scopes.concat("shared").flatMap(key => PAGES_TODAY[key].fields.map(field => `${key} ${field.id}`)).filter(key => !covered.has(key)), missing);

test("every edit saved the old way shows in the editor's preview of every rearranged page", { timeout: 180000 }, async () => {
  await rows.leaveOldDesign(design());
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, bypassCSP: true });
  try {
    const opened = await fixture.request(admin, editorPath, "GET", undefined, fixture.cookie).then(response => response.json());
    assert.deepEqual(opened.unplaced, { contact: { [firstName("contact", "contact-text")]: editsFor("contact")["contact-text"] } });
    const page = await context.newPage(), covered = new Set(), wrong = [], errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => route.fulfill({ body: "", contentType: "text/plain" }));
    const { outputFiles: [render] } = await build({ entryPoints: [join(project.root, "public/consumer-preview/assets/editor-render.js")], bundle: true,
      format: "iife", globalName: "Editor", write: false });
    const views = [];
    for (const scope of scopes) for (const state of states[scope] ?? [""]) {
      const response = await fixture.request(admin, `${editorPath}/canvas?page=${encodeURIComponent(scope)}&state=${state}`, "GET", undefined, fixture.cookie);
      assert.equal(response.status, 200);
      views.push([scope, state, await response.text()]);
    }
    for (const [scope, markup] of await viewsWithNoSample(project.root)) views.push([scope, "another view", `<!doctype html><main>${markup}</main>`]);
    for (const [scope, state, html] of views) {
      // The preview's own scripts never run in the editor either: its frame only allows the editor to draw in it.
      await page.setContent(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, ""), { waitUntil: "commit" });
      await page.addScriptTag({ content: render.text });
      await page.evaluate(({ scope, saved }) => { Editor.mountEditorCanvas(document, { scope, document: saved }); }, { scope, saved: namedDocument(opened.draft) });
      for (const item of await wrongPlaces(page, ["shared", scope], covered)) wrong.push({ where: `${scope} ${state}`, ...item });
    }
    assert.deepEqual(wrong, []);
    assert.deepEqual(errors, []);
    sameApartFrom(covered, ["contact contact-text", ...neverDrawn]);
  } finally { await context.close(); }
});

const liveScopes = scopes.filter(key => !["finder", "cart", "product"].includes(key));
/** Reads each published page twice: as it arrives, and once its own scripts have finished with it. */
async function publishedPages(scopesToRead, keysFor, covered) {
  const wrong = [], errors = [];
  const plain = await browser.newContext({ javaScriptEnabled: false });
  const live = await openLocalBrowser(fixture, browser, { width: 1280, height: 900 });
  try {
    await plain.route("**/*", route => route.abort());
    const arrived = await plain.newPage(), page = await live.newPage();
    page.on("pageerror", error => errors.push(error.message));
    const read = async (target, where, keys) => {
      for (const item of await wrongPlaces(target, keys, covered)) wrong.push({ where, ...item });
    };
    for (const scope of scopesToRead) {
      const path = PAGES[scope].path;
      const response = await fixture.request(retail, path);
      assert.equal(response.status, 200, path);
      const html = await response.text();
      assert.ok(!/<script>window\.changedByAnEdit|<img src=x/.test(html), "saved words are never sent as HTML");
      await arrived.setContent(html, { waitUntil: "commit" });
      // The account and checkout pages put their edits in with their own scripts.
      await read(arrived, path + " as it arrives", keysFor(scope).filter(key => !["account", "checkout"].includes(key)));
      await page.goto(retail + path);
      await page.waitForLoadState("networkidle");
      await read(page, path, keysFor(scope));
      const photos = page.locator("[data-gallery-index]");
      for (let i = 1; i < await photos.count(); i += 1) {
        await photos.nth(i).click();
        await read(page, `${path} photo ${i + 1}`, keysFor(scope));
      }
    }
    assert.equal(await page.evaluate(() => window.changedByAnEdit), undefined);
    return { wrong, errors, page, read, close: () => Promise.all([plain.close(), live.close()]) };
  } catch (error) {
    await Promise.all([plain.close(), live.close()]);
    throw error;
  }
}

test("publishing from the editor puts every one of them on the rearranged shop", { timeout: 240000 }, async () => {
  await rows.leaveOldDesign(design(), { schema: 1, theme: "heritage", pages: {} });
  const context = await openLocalBrowser(fixture, browser, { width: 1440, height: 960 }, true);
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(admin + "/#consumer/editor");
    const canvas = page.frameLocator('iframe[title^="Editable storefront preview"]');
    await canvas.locator('[data-edit="home.hero-title"][data-consumer-editable]').waitFor();
    const kept = page.locator(".ce-kept");
    assert.equal(await kept.locator("summary").textContent(), "1 saved edit has no place on the page");
    await kept.locator("summary").click();
    assert.match(await kept.locator("li").textContent(), /^Contact.* · Saved text \d+ for contact <b>&amp;<\/b>Remove$/);
    if (process.env.CONSUMER_SCREENSHOT_DIR) {
      await mkdir(process.env.CONSUMER_SCREENSHOT_DIR, { recursive: true });
      for (const colorScheme of ["light", "dark"]) for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["ipad", { width: 820, height: 1180 }]]) {
        await page.emulateMedia({ colorScheme });
        await page.setViewportSize(viewport);
        await kept.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${process.env.CONSUMER_SCREENSHOT_DIR}/kept-edits-${size}-${colorScheme}.png`, animations: "disabled" });
      }
    }
    await page.getByRole("button", { name: "Publish", exact: true }).click();
    await page.locator("#sheet").getByRole("button", { name: "Publish storefront", exact: true }).click();
    await page.getByText("Published to the consumer storefront.", { exact: true }).waitFor();
  } finally { await context.close(); }

  const covered = new Set();
  const shop = await publishedPages(liveScopes, scope => ["shared", scope], covered);
  try {
    const { page, read, wrong, errors } = shop;
    await page.goto(retail + PAGES["product:bom-jesus"].path);
    await page.waitForLoadState("networkidle");
    const add = page.locator('[data-edit="product.add-to-cart"]:visible').first();
    await add.click();
    await page.locator('[data-edit="cart.title"]:visible').waitFor();
    await read(page, "the cart", ["shared", "cart"]);
    assert.deepEqual(wrong, []);
    assert.deepEqual(errors, []);
    for (const [scope, id] of [["home", "hero-title"], ["shared", "announcement"], ["product:bom-jesus", "product-title"], ["guides", "aeropress-photo"], ["cart", "title"]]) {
      assert.ok(covered.has(`${scope} ${id}`), id);
    }
    // Everything on the pages customers can read without signing in or paying, down to the last word.
    const open = liveScopes.concat("shared").filter(key => !["account", "checkout"].includes(key));
    assert.deepEqual(open.flatMap(key => PAGES_TODAY[key].fields.map(field => `${key} ${field.id}`))
      .filter(key => !covered.has(key)), ["contact contact-text", ...neverDrawn]);
  } finally { await shop.close(); }
});

test("a saved order, hidden section, section style and product template still apply on the rearranged shop", { timeout: 120000 }, async () => {
  const order = PAGES_TODAY.home.sections.map(section => section.id);
  const wanted = [order[0], ...order.slice(1).reverse()], hidden = wanted[1];
  const template = filedTheOldWay("product", editsFor("product"));
  const saved = { schema: 1, theme: "sage", pages: {
    home: { sections: wanted, hidden: [hidden], sectionStyles: { [wanted[2]]: { width: "wide" } } },
    product: { fields: template },
    "product:bom-jesus": { fields: { "product-title": "Its own title" } },
  } };
  await rows.leaveOldDesign(saved, { schema: 1, theme: "heritage", pages: {} });
  const state = await fixture.request(admin, editorPath, "GET", undefined, fixture.cookie).then(response => response.json());
  const published = await fixture.request(admin, editorPath + "/publish", "POST", { revision: state.revision }, fixture.cookie);
  assert.equal(published.status, 200, await published.clone().text());
  const context = await openLocalBrowser(fixture, browser, { width: 1280, height: 900 });
  try {
    const page = await context.newPage();
    await page.goto(retail);
    await page.waitForLoadState("networkidle");
    const seen = await page.evaluate(() => [...document.querySelectorAll('[data-edit^="home.section-"]')]
      .filter(node => node.getClientRects().length)
      .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
      .map(node => node.dataset.edit.slice("home.section-".length)));
    assert.deepEqual(seen, wanted.filter(id => id !== hidden));
    assert.equal(await page.locator("html").getAttribute("data-consumer-theme"), "sage");
    assert.ok(await page.locator(`[data-edit="home.section-${wanted[2]}"][data-consumer-layout-id="${wanted[2]}"]`).count());
    await page.goto(retail + PAGES["product:bom-jesus"].path);
    await page.waitForLoadState("networkidle");
    assert.equal(await page.locator('[data-edit="product.product-title"]').first().textContent(), "Its own title");
    assert.equal((await page.locator('[data-edit="product.add-to-cart"]').first().textContent()).trim(), editsFor("product")["add-to-cart"]);
  } finally { await context.close(); }
});

test("a saved edit with no place can be removed, and unsaved words in the tab stay", { timeout: 90000 }, async () => {
  const doc = pages => ({ schema: 1, theme: "heritage", pages });
  await rows.leaveOldDesign(doc({ home: { fields: { "text-dccb6dfc47de": "Saved words", "text-ffffffffffff": "From an earlier page" } }, account: { fields: { "text-598be641325f": "Good morning" } } }));
  const context = await openLocalBrowser(fixture, browser, { width: 390, height: 844 }, true);
  try {
    const page = await context.newPage(), sheet = page.locator("#sheet"), kept = page.locator(".ce-kept");
    page.setDefaultTimeout(12000);
    await page.goto(admin + "/#consumer/editor");
    const words = page.frameLocator('iframe[title^="Editable storefront preview"]').locator('[data-edit="home.hero-text"][data-consumer-editable]');
    await words.click();
    const select = page.getByRole("combobox", { name: "Page content", exact: true });
    const editor = page.getByRole("textbox", { name: await select.locator("option:checked").textContent(), exact: true });
    assert.equal(await editor.inputValue(), "Saved words");
    await editor.fill("Not saved yet");
    await kept.locator("summary").click();
    assert.equal(await kept.locator("li").count(), 2);
    const remove = kept.getByRole("button", { name: "Remove Home · From an earlier page", exact: true });
    const box = await remove.boundingBox();
    // Chromium can measure a 44px button as 43.99997 when it sits part way down a pixel.
    assert.ok(box.height >= 43.99 && box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
    await remove.click();
    await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await kept.locator("li").count(), 2);
    await remove.click();
    await sheet.getByRole("button", { name: "Remove edit", exact: true }).click();
    await page.getByText("Saved edit removed.", { exact: true }).waitFor();
    assert.equal(await kept.locator("summary").textContent(), "1 saved edit has no place on the page");
    assert.equal(await editor.inputValue(), "Not saved yet");
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    await page.getByText("Draft saved. You can return to it before publishing.", { exact: true }).waitFor();
    assert.deepEqual(JSON.parse((await rows.state()).draft).pages, { home: { fields: { "text-dccb6dfc47de": "Not saved yet" } }, account: { fields: { "text-598be641325f": "Good morning" } } });
    await kept.getByRole("button", { name: "Remove My account · Good morning", exact: true }).click();
    await sheet.getByRole("button", { name: "Remove edit", exact: true }).click();
    await kept.waitFor({ state: "hidden" });
  } finally { await context.close(); }
});
