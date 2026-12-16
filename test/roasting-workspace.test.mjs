import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../public/admin/roasting.js", import.meta.url), "utf8");
const render = v => v == null || v === false ? "" : Array.isArray(v) ? v.map(render).join("") : String(v);
const html = (strings, ...parts) => strings.map((str,i) => str + render(parts[i])).join("");

async function workspace(row, config = {}) {
  const snapshot = {
    demandGrams: 15000, rows: [{coffee:"a", title:"Example", demandGrams:15000, stockGrams:0, remainingGrams:15000,
      heldGrams:0, releasedGrams:0, batchesNeeded:2, greenGrams:9000, greenBatches:0, orders:[], ...row}],
    settings:{chargeGrams:10000, yieldGrams:9000}, lots:[], issues:[], batches:[], ...config
  };
  const context = {window:{}, document:{querySelector:() => null}, URLSearchParams};
  vm.runInNewContext(source,context);
  let content;
  const paths = [];
  const reload = async () => {
    content = await ui.view(async path => {paths.push(path); return snapshot;});
    return true;
  };
  const ui = context.window.AdminRoasting({
    active:() => true, closeSheet(){}, html, svg:() => "", reload,
    api:() => assert.fail("Planning and purchasing must not send writes.")
  });
  await reload();
  return {
    get content() {return content;},
    paths, action:ui.action
  };
}

test("Roastery uses the authorised demand and full-batch charge in Purchasing", async () => {
  const ui = await workspace({});
  assert.match(ui.content, /15 kg left to roast/);
  assert.match(ui.content, /Demand by coffee/);
  await ui.action("rh-tab", "purchasing");
  assert.match(ui.content, /20 kg needed/);
  assert.match(ui.content, /11 kg short/);
  assert.deepEqual(ui.paths, ["/api/admin/roasting", "/api/admin/roasting"]);
});

test("Purchasing flags uncertain counts, unconfigured yields and split lots instead of proposing a purchase", async () => {
  for (const [row, config, message] of [
    [{stockGrams:null,remainingGrams:null,batchesNeeded:null},{},/Count stock/],
    [{batchesNeeded:null},{settings:{chargeGrams:null,yieldGrams:null}},/Set yield/],
    [{greenGrams:21000,greenBatches:1},{},/Split lots/]
  ]) {
    const ui = await workspace(row, config);
    await ui.action("rh-tab","purchasing");
    assert.match(ui.content, message);
    assert.match(ui.content, /Green shortfall<\/dt><dd>To check/);
    assert.doesNotMatch(ui.content, /kg short/);
  }
});

test("Unverified orders prevent showing a clear plan and a zero buying requirement", async () => {
  const ui = await workspace({}, {rows:[], demandGrams:0, issues:[{reason:"Unknown product"}]});
  assert.match(ui.content, /Check order lines/);
  assert.doesNotMatch(ui.content, /0 kg left to roast/);
  assert.doesNotMatch(ui.content, /rh-progress|No coffee due|No unpacked coffee due/);
  await ui.action("rh-tab","purchasing");
  assert.match(ui.content, /Green shortfall<\/dt><dd>To check/);
});

test("Coverage only displays verified progress, with an action when demand is outside the plan", async () => {
  const partial = await workspace({stockGrams:3000, remainingGrams:12000});
  assert.match(partial.content, /20% covered/);
  assert.match(partial.content, /progress value="3000" max="15000"/);
  const uncounted = await workspace({stockGrams:null,remainingGrams:null,batchesNeeded:null});
  assert.doesNotMatch(uncounted.content, /rh-progress/);
  const undated = await workspace({}, {rows:[],demandGrams:0,undatedCount:1,undatedGrams:5000});
  assert.match(undated.content, /Change coverage/);
  assert.doesNotMatch(undated.content, /rh-progress/);
});

test("Unreleased coffee stays out of usable stock and opens the review queue", async () => {
  const ui = await workspace({heldGrams:12000},{heldCount:1});
  assert.match(ui.content, /15 kg left to roast/);
  await ui.action("rh-tab","purchasing");
  assert.match(ui.content, /Review hold/);
  assert.doesNotMatch(ui.content, /kg short/);
  await ui.action("rh-held","a");
  assert.equal(ui.paths.at(-1), "/api/admin/roasting?held=1");
  assert.match(ui.content, /Recent batches/);
});
