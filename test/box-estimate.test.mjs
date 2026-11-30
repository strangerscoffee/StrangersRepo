// The multi-box packing desk fills each box's weight from its bags (the owner's figures, 27 Nov 2026).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const context = {};
context.globalThis = context;
vm.runInNewContext(readFileSync(new URL("../public/shared/wholesale-preparation.js", import.meta.url), "utf8"), context);
const { boxEstimate } = context.SCWholesalePreparation;

test("a box's estimate is its bags plus 500 g for the box and packing", () => {
  const lines = [{ grams: 1000 }, { grams: 250 }, { grams: 1000, pack: "kilo" }];
  assert.equal(boxEstimate(lines, [22, 0, 0]), 22 * 1055 + 500);
  assert.equal(boxEstimate(lines, ["2", "4", "1"]), 2 * 1055 + 4 * 283 + 1055 + 500);
  assert.equal(boxEstimate(lines, [0, 0, 0]), 0);
  assert.equal(boxEstimate(lines, ["", "x", -1]), 0);
  assert.equal(boxEstimate(lines, [29, 0, 0]), 31095, "not capped, so an overweight box shows");
});
