// Every email and PDF, for a wide set of made-up cases, against a fingerprint of what it said before release 1.7 gave
// them the shared look. A look may change here; a word, figure, link, recipient, date or page may not.
// Meant to change the words? Read the difference, then:
//   PAPER_WORDS=save node --no-warnings --experimental-strip-types --test test/paper-words.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { emailColours, pdfColours } from "../src/design/colours.ts";
import { calendar, colours, emails, links, load, pdfFacts, pdfs, words } from "./paper-samples.mjs";

const FIXTURE = new URL("./fixtures/paper-words.json", import.meta.url), ROOT = fileURLToPath(new URL("..", import.meta.url));
const print = (value) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex").slice(0, 12);
const prints = (facts) => Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined).map(([name, value]) => [name, print(value)]));

let mail, docs, now;
before(async () => {
  const all = await load(process.env.PAPER_ROOT || ROOT);
  mail = await emails(all); docs = await pdfs(all);
  now = {
    calendar: print(calendar(all)),
    emails: Object.fromEntries(Object.entries(mail).map(([name, { subject, html, text, envelope }]) => [name, prints({ subject, words: words(html), links: links(html), text, envelope })])),
    // A shop receipt's file date is when it was made, as before.
    pdfs: Object.fromEntries(Object.entries(docs).map(([name, bytes]) => { const { created, ...facts } = pdfFacts(bytes); return [name, prints(name.startsWith("shop") ? facts : { ...facts, created })]; })),
  };
  if (process.env.PAPER_WORDS === "save") writeFileSync(FIXTURE, JSON.stringify(now, null, 1) + "\n");
});

test("every email and PDF still says exactly what it said", () => {
  const saved = JSON.parse(readFileSync(FIXTURE, "utf8")), changed = [];
  for (const kind of ["emails", "pdfs"]) {
    assert.deepEqual(Object.keys(now[kind]), Object.keys(saved[kind]), `the same ${kind}`);
    for (const [name, facts] of Object.entries(saved[kind])) for (const part of new Set([...Object.keys(facts), ...Object.keys(now[kind][name])])) {
      if (facts[part] !== now[kind][name][part]) changed.push(`${kind}: ${name}: ${part}`);
    }
  }
  assert.deepEqual(changed, []);
  assert.equal(now.calendar, saved.calendar, "the calendar file");
});

test("emails use only the shared colours and survive real mail apps", () => {
  const allowed = new Set(Object.values(emailColours));
  for (const [name, { html }] of Object.entries(mail)) {
    const found = new Set((html.replace(/&#\d+;|href="[^"]*"/g, "").match(/#[0-9a-f]{3,8}\b/gi) || []).filter((c) => /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(c)));
    assert.deepEqual([...found].filter((c) => !allowed.has(c)), [], `${name}: a colour of its own`);
    assert.doesNotMatch(html, /<(?:script|link|style|iframe|form)\b|@import|@font-face|url\(|\son\w+=|(?:href|src)='/i, name);
    for (const [, src] of html.matchAll(/<img[^>]*\ssrc="([^"]*)"/g)) assert.match(src, /\/(?:mark\.png|[\w-]+\.jpg)$/, `${name}: ${src}`);
    if (!name.startsWith("crm")) assert.doesNotMatch(html, /<img/, name);
    for (const [img] of html.matchAll(/<img[^>]*>/g)) assert.match(img, /\salt="/, name);
    assert.match(html, /name="viewport"/, name);
    assert.ok(Buffer.byteLength(html) < 90_000, `${name}: Gmail cuts off an email over 102 KB`);
    // Each fill says the colour of the words on it, so an app that darkens an email changes both.
    for (const [box] of html.matchAll(/<(?:td|div|span|blockquote)[^>]*\sstyle="[^"]*background:#(?!ffffff)[^"]*"/g)) {
      if (/width:10px/.test(box)) continue; // the key's small squares hold no words
      assert.match(box, /[;"\s]color:#/, `${name}: ${box.slice(0, 200)}`);
    }
  }
});

test("PDFs use only the shared colours", () => {
  const rgb = (hex) => [1, 3, 5].map((i) => String(+(parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(2))).join(" ");
  const allowed = new Set(Object.values(pdfColours).map(rgb));
  for (const [name, bytes] of Object.entries(docs)) assert.deepEqual(colours(bytes).filter((c) => !allowed.has(c)), [], name);
});
