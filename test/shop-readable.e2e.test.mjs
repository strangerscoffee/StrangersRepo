// The shop stays readable: the contact form's boxes in both modes, a page theme with a different theme on its cart,
// finder, header and footer, and prices and the drawer when the customer's text is larger.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { emptyDocument } from "../public/consumer-preview/assets/editor-model.js";
import { admin, editorPath, openLocalBrowser, retail, startEditorFixture } from "./editor-integration-fixture.mjs";

const cartKey = "strangers-coffee-proposal.cart.v1";
const house = { id: "house-blend", size: "250g", grind: "Whole bean", qty: 1 };
let browser, fixture;
before(async () => {
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  fixture = await startEditorFixture();
});
after(async () => { await browser?.close(); await fixture?.stop(); });

async function visit(colorScheme, viewport = { width: 390, height: 844 }) {
  const phone = viewport.width < 700;
  const context = await openLocalBrowser(fixture, browser, viewport, false, { hasTouch: phone, isMobile: phone });
  await context.addInitScript(([key, line]) => localStorage.setItem(key, JSON.stringify([line])), [cartKey, house]);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
  return { page, close: () => context.close() };
}
async function publish(theme, inner) {
  const change = async (path, method, body) => {
    const response = await fixture.request(admin, editorPath + path, method, body, fixture.cookie);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const design = emptyDocument();
  design.theme = theme;
  if (inner) for (const part of ["shared", "cart", "finder"]) design.pages[part] = { ...design.pages[part], theme: inner };
  const { revision } = await change("", "GET");
  const saved = await change("", "PUT", { revision, document: design });
  await change("/publish", "POST", { revision: saved.revision });
}

/** The visible words and icon buttons in some parts of the page that are too faint: 4.5 to 1, or 3 to 1 when large. */
const faint = (page, parts) => page.evaluate(parts => {
  const dot = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
  const read = colour => {
    dot.clearRect(0, 0, 1, 1);
    dot.fillStyle = colour;
    dot.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = dot.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top, under) => [0, 1, 2].map(i => top[i] * top[3] + under[i] * (1 - top[3]));
  const light = colour => colour.map(part => (part /= 255) <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4)
    .reduce((sum, part, i) => sum + part * [.2126, .7152, .0722][i], 0);
  const found = [];
  let seen = 0;
  for (const root of document.querySelectorAll(parts)) for (const node of root.querySelectorAll("*")) {
    const words = node.matches("input:not([type=radio],[type=checkbox]),select,textarea") ? node.value : [...node.childNodes].filter(child => child.nodeType === 3).map(child => child.data).join("").trim();
    if (!words || !node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || node.closest("[aria-hidden=true],.sr-only,.norwich-pack,option")) continue;
    const style = getComputedStyle(node), layers = [];
    for (let parent = node; parent; parent = parent.parentElement) {
      const colour = read(getComputedStyle(parent).backgroundColor);
      layers.push(colour);
      if (colour[3] === 1) break;
    }
    const back = layers.reverse().reduce((under, layer) => over(layer, under), read("Canvas").slice(0, 3));
    const [high, low] = [light(over(read(style.color), back)), light(back)].sort((a, b) => b - a);
    const size = parseFloat(style.fontSize), need = size >= 24 || (size >= 18.66 && style.fontWeight >= 700) ? 3 : 4.5;
    const score = (high + .05) / (low + .05);
    seen += 1;
    if (score < need) found.push(`${score.toFixed(2)} "${words.slice(0, 40)}"`);
  }
  return { seen, found };
}, parts);
async function readable(page, parts, where, atLeast) {
  const { seen, found } = await faint(page, parts);
  assert.ok(seen >= atLeast, `${where}: only ${seen} pieces of text were found`);
  assert.deepEqual(found, [], where);
}
async function openCart(page) {
  await page.goto(retail + "/coffee/");
  await page.locator("#products .product").first().waitFor();
  await page.getByRole("button", { name: /^Cart/ }).click();
  await page.locator("#dialog[open] .totals").waitFor();
  await page.waitForFunction(() => document.querySelector("#dialog").getAnimations().every(animation => animation.playState === "finished"));
}

test("the contact form's five boxes match, and what's typed in them can be read in light and dark", { timeout: 60000 }, async () => {
  for (const mode of ["light", "dark"]) for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
    const { page, close } = await visit(mode, viewport);
    try {
      await page.goto(retail + "/contact/");
      const boxes = page.locator("#contact-form :is(input, textarea)");
      await page.locator("#contact-form fieldset:enabled").waitFor();
      assert.equal(await boxes.count(), 5);
      for (const box of await boxes.all()) await box.fill("jamie@example.test");
      await page.getByRole("button", { name: "Send message" }).focus();
      await page.mouse.move(0, 0);
      const looks = await boxes.evaluateAll(nodes => nodes.map(node => {
        const { backgroundColor, borderTopColor, borderTopLeftRadius, color } = getComputedStyle(node);
        return JSON.stringify({ backgroundColor, borderTopColor, borderTopLeftRadius, color });
      }));
      assert.equal(new Set(looks).size, 1, looks.join("\n"));
      await readable(page, "#contact-form", `${mode} ${viewport.width}px`, 12);
    } finally { await close(); }
  }
});

for (const [theme, inner] of [["espresso", "heritage"], ["heritage", "espresso"], ["sage", "espresso"], ["heritage", "oat"]]) {
  test(`${inner} parts on a published ${theme} shop have their own readable colours`, { timeout: 90000 }, async () => {
    await publish(theme, inner);
    for (const mode of ["light", "dark"]) {
      const { page, close } = await visit(mode);
      try {
        const where = `${theme} shop, ${inner} parts, ${mode} device`;
        await openCart(page);
        assert.equal(await page.locator("#dialog").getAttribute("data-consumer-theme"), inner);
        await readable(page, "#dialog", `${where}: cart`, 15);
        await page.locator("#close-dialog").click();
        await page.locator("#dialog").waitFor({ state: "hidden" });
        await readable(page, ".site-header, .notice, .site-footer", `${where}: header and footer`, 10);
        await page.getByRole("button", { name: "Menu", exact: true }).click();
        await page.locator("#mobile-menu").getByRole("button").first().waitFor();
        await readable(page, "#mobile-menu", `${where}: menu`, 5);
        await page.locator("#mobile-menu [data-find]").click();
        await page.locator("#finder-form").waitFor();
        await readable(page, "#dialog", `${where}: finder`, 10);
        // The page round them keeps its own theme.
        await page.keyboard.press("Escape");
        await readable(page, "#shelf-title, .shelf-results, #products", `${where}: the page itself`, 20);
      } finally { await close(); }
    }
  });
}

test("a part in the shop's usual colours follows the visitor's switch between light and dark", { timeout: 60000 }, async () => {
  await publish("espresso", "heritage");
  const { page, close } = await visit("light", { width: 1280, height: 900 });
  try {
    await page.goto(retail + "/coffee/");
    const header = page.locator('.site-header[data-consumer-theme="heritage"]');
    await header.waitFor();
    assert.equal(await header.getAttribute("data-theme"), "light");
    await page.locator(".norwich-scheme").click();
    await page.locator('.site-header[data-theme="dark"]').waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark", "an espresso page is always dark");
    await readable(page, ".site-header", "header after the switch", 5);
  } finally { await close(); }
});

/** Prices that wrap in the middle, and anything in the drawer past the edge of the screen. */
const brokenPrices = page => page.evaluate(() => [...document.querySelectorAll("#dialog[open] *, .retail-product-form *, .retail-checkout-page *")].filter(node =>
  node.checkVisibility() && !node.childElementCount && /^(?:£[\d.,]+|Free)$/.test(node.textContent.trim())).filter(node => {
  const range = document.createRange();
  range.selectNodeContents(node);
  return new Set([...range.getClientRects()].map(box => Math.round(box.top))).size > 1;
}).map(node => node.textContent.trim()));
const pastTheEdge = page => page.evaluate(() => [document.querySelector("#dialog"), ...document.querySelectorAll("#dialog :is(button, a, dd, b, strong, input, output)")]
  .filter(node => node.checkVisibility()).filter(node => { const box = node.getBoundingClientRect(); return box.right > document.documentElement.clientWidth + 1 || box.left < -1; })
  .map(node => (node.getAttribute("aria-label") || node.textContent).trim().slice(0, 30)));
/** How wide the page really is: a phone widens its view to fit anything that doesn't fit the screen. */
const fullWidth = page => page.evaluate(() => Math.max(innerWidth, document.documentElement.scrollWidth));

test("prices stay whole and the cart fits the screen when the customer's text is larger", { timeout: 120000 }, async () => {
  await publish("heritage");
  for (const [width, size] of [[390, 16], [390, 24], [390, 32], [320, 20], [320, 24], [320, 32]]) {
    const { page, close } = await visit("light", { width, height: 844 });
    const larger = () => page.evaluate(size => document.documentElement.style.setProperty("font-size", size + "px", "important"), size);
    try {
      const where = `${width}px wide, ${size}px text`;
      await openCart(page);
      await larger();
      assert.deepEqual(await brokenPrices(page), [], `cart, ${where}`);
      assert.deepEqual(await pastTheEdge(page), [], `cart, ${where}`);
      assert.equal(await fullWidth(page), width, `cart, ${where}`);
      await page.goto(retail + "/coffee/p/house-blend/");
      await page.locator(".retail-product-sizes").waitFor();
      await larger();
      assert.deepEqual(await brokenPrices(page), [], `coffee page, ${where}`);
      assert.equal(await fullWidth(page), width, `coffee page, ${where}`);
      await page.goto(retail + "/checkout/");
      await page.locator("main .totals").first().waitFor({ state: "attached" });
      await larger();
      assert.deepEqual(await brokenPrices(page), [], `checkout, ${where}`);
      assert.equal(await fullWidth(page), width, `checkout, ${where}`);
    } finally { await close(); }
  }
});
