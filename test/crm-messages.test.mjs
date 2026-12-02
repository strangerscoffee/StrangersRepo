import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const { build } = createRequire(import.meta.url)("esbuild");
const result = await build({
  entryPoints: [fileURLToPath(new URL("../src/crmMessages.ts", import.meta.url))],
  bundle: true, write: false, platform: "neutral", format: "esm", logLevel: "silent",
});
const { crmChannels, crmOccasions, crmExampleContext, renderCrmMessage } =
  await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64"));
const admin = "https://admin.staffstrangerscoffee.com";
const unsubscribe = admin + "/crm/unsubscribe?t=recipient-token&s=consumer";

test("the approved CRM occasions and channel-specific copies are complete", () => {
  const all = "email sms rcs whatsapp push";
  const order = [
    ["second-order", all], ["refill", all], ["welcome", "email sms push"], ["winback", "email sms"],
    ["basket", all], ["vip", all], ["general", all], ["brew-guide", "email whatsapp"],
    ["dispatch", "email sms rcs push"], ["wholesale-reorder", "email"], ["invoice", "email"], ["care-follow-up", "email"],
  ];
  assert.deepEqual(crmChannels.map(item => item.id), all.split(" "));
  assert.deepEqual(crmOccasions.map(item => [item.id, item.channels.join(" ")]), order);
  for (const occasion of crmOccasions) {
    assert.ok(occasion.label && occasion.group && occasion.description, occasion.id);
    for (const { id } of crmChannels) {
      if (!occasion.channels.includes(id)) {
        assert.throws(() => renderCrmMessage(occasion.id, id, {}), RangeError);
        continue;
      }
      const sample = renderCrmMessage(occasion.id, id, crmExampleContext(occasion.id));
      const live = renderCrmMessage(occasion.id, id, { links: { unsubscribe } });
      assert.ok(sample.subject && live.subject && sample.text && live.text, occasion.id + " " + id);
      assert.equal(Boolean(live.html), id === "email");
      if (id === "sms") assert.match(live.text, /^Strangers Coffee: /);
      if (id !== "push") assert.equal(live.text.includes(unsubscribe), occasion.marketing);
    }
  }
  assert.throws(() => renderCrmMessage("__proto__", "email", {}), RangeError);
  assert.throws(() => crmExampleContext("unknown"), RangeError);
});

test("generic live templates contain no preview identity, tracking or invoice facts", () => {
  for (const occasion of crmOccasions) for (const channel of occasion.channels) {
    const message = renderCrmMessage(occasion.id, channel, {});
    const content = [message.subject, message.text, message.html].join("\n");
    assert.doesNotMatch(content, /Samira|Daisy|Ruby|Amelia|Emma|Hannah|Priya|Theo|Maya|Alex|Rowan|Blackbird|SC-DE000003|WS-INV-DEMO-004|£240\.00|preview=1|strangers\.example/);
  }
  const dispatch = renderCrmMessage("dispatch", "email", { orderReference: "SC-11000071", dispatchCarrier: "Royal Mail" });
  assert.match(dispatch.text, /SC-11000071/);
  assert.doesNotMatch(dispatch.text, /has (?:been dispatched|collected)|on its way|Royal Mail/);
  const care = renderCrmMessage("care-follow-up", "email", {});
  assert.doesNotMatch(care.text, /asked the carrier|update your case/);
  const basket = renderCrmMessage("basket", "sms", { links: { basket: "https://strangerscoffee.com/cart" } });
  assert.doesNotMatch(basket.text, /saved basket|\/cart/);
});

test("verified coffee, shipping and invoice facts personalise the approved copy", () => {
  const order = "SC-00000012";
  const trackingUrl = "https://www.royalmail.com/track-your-item#/tracking-results/AB123456789GB";
  const dispatch = renderCrmMessage("dispatch", "email", {
    firstName: "Ari", orderReference: order, dispatchConfirmed: true, dispatchCarrier: "royal-mail",
    links: { order: trackingUrl, unsubscribe },
  });
  assert.equal(dispatch.subject, "Your coffee order " + order + " has been dispatched");
  assert.ok(dispatch.text.includes("Royal Mail has collected your order " + order));
  assert.ok(dispatch.html.includes('href="' + trackingUrl + '"'));
  assert.ok(!dispatch.html.includes(unsubscribe));

  const invoice = renderCrmMessage("invoice", "email", {
    invoiceReference: "WS-INV-12345", invoiceBalancePence: 58200, invoiceDueDate: "2026-11-28",
    links: { invoice: "https://strangerscoffee.trade/#invoices" },
  });
  assert.match(invoice.text, /£582\.00 on invoice WS-INV-12345, due on 28 November 2026/);
  assert.match(invoice.html, /href="https:\/\/strangerscoffee\.trade\/#invoices"/);
  assert.doesNotMatch(renderCrmMessage("invoice", "email", {
    invoiceReference: "WS-INV-12345", invoiceBalancePence: -50, invoiceDueDate: "2026-02-31",
  }).text, /£|31 February|due on/);
  assert.doesNotMatch(renderCrmMessage("invoice", "email", { invoiceBalancePence: 200 }).text, /£2\.00/);

  const refill = renderCrmMessage("refill", "email", {
    productName: "Food Hall Espresso", productVariant: "500 g · whole bean",
    links: { product: "https://strangerscoffee.com/coffee/p/house-blend" },
  });
  assert.match(refill.text, /Food Hall Espresso \(500 g · whole bean\)/);
  assert.match(refill.html, />Shop Food Hall Espresso<\/a>/);
});

test("plain copy overrides are escaped and retain brand and the scoped unsubscribe", () => {
  const subject = "The <b>roastery</b> update\r\n";
  const body = "Try <img onerror=alert(1)> & enjoy.\r\nNext line.\n\nSign-off";
  const context = { subject, body, links: { unsubscribe } };
  const email = renderCrmMessage("general", "email", context);
  assert.equal(email.subject, "The <b>roastery</b> update");
  assert.match(email.html, /The &lt;b&gt;roastery&lt;\/b&gt; update/);
  assert.match(email.html, /Try &lt;img onerror=alert\(1\)&gt; &amp; enjoy\.<br>Next line\.<\/p>/);
  assert.doesNotMatch(email.html, /<img onerror=|<script|data:|javascript:/);
  assert.match(email.html, /Strangers Coffee Company/);
  assert.ok(email.html.includes('href="' + unsubscribe.replace("&", "&amp;") + '"'));
  assert.ok(email.text.includes(body.replaceAll("\r\n", "\n")));
  assert.ok(email.text.includes(unsubscribe));

  const sms = renderCrmMessage("general", "sms", context);
  assert.match(sms.text, /^Strangers Coffee: Try /);
  assert.ok(sms.text.includes(unsubscribe));
  assert.deepEqual(renderCrmMessage("general", "push", { subject: "A new roast", body: "See what's roasting." }),
    { subject: "A new roast", text: "See what's roasting." });
});

test("embedded CTA and opt-out links stay on public brand and carrier HTTPS destinations", () => {
  for (const bad of ["javascript:alert(1)", "https://strangerscoffee.com@foreign.test/path", "http://strangerscoffee.com/coffee",
    "https://strangerscoffee.com.evil.test/coffee", "https://strangerscoffee.com:444/coffee", "https://admin.staffstrangerscoffee.com/",
    "https://preview.staffstrangerscoffee.com/%61pi/private-record", "https://staffstrangerscoffee.com/rota/"]) {
    const message = renderCrmMessage("general", "email", { links: { shop: bad, unsubscribe: bad, mediaBase: bad } });
    assert.match(message.html, /href="https:\/\/strangerscoffee\.com\/coffee"/);
    assert.equal(message.html.includes("Unsubscribe</a>"), false);
    assert.ok(!message.html.includes(bad + '"'));
  }
  const sample = crmExampleContext("general");
  assert.match(renderCrmMessage("general", "email", sample).html, /\/crm\/unsubscribe\?preview=1/);
  sample.links.shop = "https://strangerscoffee.com/coffee";
  assert.equal(crmExampleContext("general").links.shop, undefined);
});

test("the image-independent email layout uses accessible text, standard tables, and real media", async () => {
  const photos = new Set();
  for (const item of crmOccasions) {
    const email = renderCrmMessage(item.id, "email", crmExampleContext(item.id));
    assert.match(email.html, /<table role="presentation"/);
    assert.match(email.html, /<h1 style=/);
    assert.match(email.html, /https:\/\/admin\.staffstrangerscoffee\.com\/admin\/crm-media\/mark\.png/);
    assert.match(email.html, /Roasted in Norwich/);
    assert.doesNotMatch(email.html, /<script|<button|<form|<svg|href="\/|src="\//);
    for (const match of email.html.matchAll(/src="https:\/\/admin\.staffstrangerscoffee\.com\/admin\/crm-media\/([\w-]+\.jpg)" alt="([^"]+)"/g)) {
      photos.add(match[1]);
    }
  }
  assert.deepEqual([...photos].sort(), ["brazil-fazenda-bom-jesus-natural-3.jpg", "brew-v60.jpg", "house-blend.jpg", "roastery.jpg"]);
  for (const filename of photos) {
    const file = await readFile(new URL("../public/admin/crm-media/" + filename, import.meta.url));
    assert.equal(file.subarray(0, 3).toString("hex"), "ffd8ff", filename);
  }
  const recipe = renderCrmMessage("brew-guide", "email", {});
  assert.match(recipe.text, /15 g of coffee and 250 g of water/);
  assert.match(recipe.html, />30 sec<\/strong>/);
});
