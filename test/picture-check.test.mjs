// The picture check's own sums, without a browser: it reads the browser's pictures, notices a one-pixel move and a
// small colour change, ignores rounding nobody could see, and never quietly checks nothing.
// test/picture-check.e2e.test.mjs photographs a real page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { comparePictures, compareSets } from "../scripts/pictures/compare.mjs";
import { PAGES, SITES } from "../scripts/pictures/pages.mjs";
import { readPng, writePng } from "../scripts/pictures/png.mjs";
import { choose, takeSet } from "../scripts/picture-check.mjs";

// A white picture with one box in it.
function drawing({ left = 10, colour = [80, 56, 160], width = 60, height = 40 } = {}) {
  const data = Buffer.alloc(width * height * 4, 255);
  for (let y = 8; y < 28; y++) for (let x = left; x < left + 30; x++) data.set(colour, (y * width + x) * 4);
  return writePng({ width, height, data });
}

test("a picture survives being written and read, whichever way the browser packed its rows", () => {
  const { width, height, data } = readPng(drawing());
  assert.deepEqual([width, height, [...data.subarray((8 * 60 + 10) * 4, (8 * 60 + 11) * 4)]], [60, 40, [80, 56, 160, 255]]);
  // Three bytes a pixel, with each of the five row filters in turn: every row is the same two pixels, 10 20 30 and 40 50 60.
  const rows = [[0, 10, 20, 30, 40, 50, 60], [1, 10, 20, 30, 30, 30, 30], [2, 0, 0, 0, 0, 0, 0], [3, 5, 10, 15, 15, 15, 15], [4, 0, 0, 0, 0, 0, 0]];
  const plain = writePng({ width: 2, height: 5, data: Buffer.alloc(40) });
  const chunk = (type, body) => { const out = Buffer.alloc(body.length + 12); out.writeUInt32BE(body.length); out.write(type, 4); body.copy(out, 8); return out; };
  const header = Buffer.from(plain.subarray(16, 29)); header[9] = 2;
  const packed = Buffer.concat([plain.subarray(0, 8), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.from(rows.flat()))), chunk("IEND", Buffer.alloc(0))]);
  const read = readPng(packed);
  for (let y = 0; y < 5; y++) assert.deepEqual([...read.data.subarray(y * 8, y * 8 + 8)], [10, 20, 30, 255, 40, 50, 60, 255], "row " + y);
});

test("one pixel sideways and a small colour change are caught; invisible rounding isn't", () => {
  const before = drawing();
  assert.equal(comparePictures(before, drawing()), null);
  assert.equal(comparePictures(before, drawing({ colour: [81, 55, 160] })), null, "one step out of 256 is rounding");
  const moved = comparePictures(before, drawing({ left: 11 }));
  assert.equal(moved.points, 40, "both edges of the box, 20 rows each");
  assert.deepEqual(moved.box, { left: 10, top: 8, width: 31, height: 20 });
  const tinted = comparePictures(before, drawing({ colour: [80, 56, 162] }));
  assert.deepEqual([tinted.points, tinted.largest], [600, 2]);
  const taller = comparePictures(before, drawing({ height: 41 }));
  assert.deepEqual([taller.points, taller.sizeBefore, taller.sizeAfter], [60, [60, 40], [60, 41]]);
  assert.deepEqual([...readPng(moved.picture()).data.subarray((8 * 60 + 10) * 4, (8 * 60 + 11) * 4)], [220, 0, 40, 255], "changed points are red");
});

test("the report shows what changed, what's new and what wasn't taken again", (t) => {
  const base = mkdtempSync(join(tmpdir(), "picture-report-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const save = (when, pictures) => {
    mkdirSync(join(base, when), { recursive: true });
    for (const [name, picture] of Object.entries(pictures)) writeFileSync(join(base, when, name + ".png"), picture);
    writeFileSync(join(base, when, "pictures.json"), JSON.stringify({ version: "<b>" + when, browser: "Test 1", pictures: Object.fromEntries(Object.keys(pictures).map((name) => [name, { version: when, steady: true, faults: [] }])) }));
  };
  assert.throws(() => compareSets(base), /no "before" pictures/);
  save("before", { "shop--home--phone--light": drawing(), "shop--home--phone--dark": drawing(), "rota--week--phone--light": drawing() });
  assert.throws(() => compareSets(base), /no "after" pictures/);
  save("after", { "shop--home--phone--light": drawing({ left: 11 }), "shop--home--phone--dark": drawing(), "shop--coffees--phone--light": drawing() });
  const result = compareSets(base);
  assert.deepEqual(result.changed.map((r) => r.name), ["shop--home--phone--light"]);
  assert.deepEqual(result.added.map((r) => r.name), ["shop--coffees--phone--light"]);
  assert.deepEqual([result.same.length, result.notRetaken], [1, ["rota--week--phone--light"]]);
  const page = readFileSync(result.file, "utf8");
  for (const kind of ["before", "after", "difference"]) assert.ok(page.includes(`shop--home--phone--light.${kind}.png`));
  assert.match(page, /1 of 3 pictures changed/);
  assert.ok(!page.includes("<b>before"), "names are written as text");
  // A run that stopped early leaves gaps, and gaps never pass for "the same".
  const file = join(base, "after/pictures.json"), stopped = JSON.parse(readFileSync(file, "utf8"));
  stopped.pictures["rota--week--phone--light"] = { version: "after", missing: true, steady: false, faults: [] };
  writeFileSync(file, JSON.stringify(stopped));
  assert.deepEqual(compareSets(base).missing.map((r) => r.name), ["rota--week--phone--light"]);
});

test("choosing pages: unknown names are refused, and every site is covered", async () => {
  assert.deepEqual(SITES, ["wholesale", "shop", "orders", "rota", "diary", "staff", "admin"]);
  const all = choose();
  assert.equal(all.length, PAGES.length * 6, "phone, iPad and desktop, light and dark");
  assert.equal(new Set(all.map((picture) => picture.name)).size, all.length, "every picture has its own name");
  assert.deepEqual(choose({ page: "wholesale/review", size: "phone", mode: "dark" }).map((p) => p.name), ["wholesale--review--phone--dark"]);
  assert.throws(() => choose({ site: "shops" }), /no site called shops/);
  assert.throws(() => choose({ page: "nothing" }), /no page called nothing/);
  assert.throws(() => choose({ site: "shop", page: "rota/week" }), /leave no pictures/);
  await assert.rejects(takeSet({ when: "before", base: join(import.meta.dirname, "pictures"), chosen: [] }), /outside the project/);
});
