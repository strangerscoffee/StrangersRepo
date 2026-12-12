import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const source = file => readFileSync(new URL("../public/admin/" + file, import.meta.url), "utf8");
const html = (strings, ...values) => strings.map((line, i) => line + (values[i] ?? "")).join("");
const gate = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test("Sickness follow-up includes low-score cases that have specific review flags", async () => {
  let data = { records: [], review: [], employees: [], bands: [], absences: [] };
  const context = { window: {} };
  vm.runInNewContext(source("sickness.js"), context);
  const sickness = context.window.AdminSickness({ api: async () => data, links: () => ({}), reload: async () => true, html, raw: x => x, svg: x => x, head: x => x });
  const employee = (name, userId, toReview) => ({ name, userId, band: { key: "none" }, score: 1, days: 1, spells: 1, toReview });
  data = { ...data, employees: [employee("Needs a check", "flagged", 1), employee("No check needed", "clear", 0)] };
  await sickness.act("sick-filter", "review");
  const output = await sickness.view();
  assert.match(output, /data-id="flagged"/);
  assert.doesNotMatch(output, /data-id="clear"|No matching people/);
});

test("late sickness save and removal responses never replace or close an unrelated sheet", async () => {
  const fields = { skExclude: { value: "Disability", addEventListener() {} }, skOther: { value: "" }, skContinues: { checked: false } };
  const context = { window: {}, document: { getElementById: id => fields[id], querySelector: selector => selector === ".sk-page" ? {} : null } };
  vm.runInNewContext(source("sickness.js"), context);
  const data = { records: [{ id: "form", userId: "employee", name: "Example", from: "2026-12-01", to: "2026-12-01", answers: {}, changes: [] }],
    review: [], employees: [{ name: "Example", userId: "employee", band: { key: "none" }, score: 1, days: 1, spells: 1 }],
    bands: [], excludeReasons: ["Disability"], absences: [{ id: "absence", name: "Example", userId: "employee", from: "2026-12-01", to: "2026-12-01", reviewVersion: 1 }] };
  let response, sheet, notices = [];
  const sickness = context.window.AdminSickness({ api: async method => method === "GET" ? data : response.promise, links: () => ({}), reload: async () => true, html, raw: x => x, svg: x => x, head: x => x,
    toast: message => notices.push(message), openSheet: (markup, act) => { sheet = { markup, act }; }, closeSheet: () => { sheet = null; } });
  await sickness.view();
  for (const [action, id, submit] of [["sick-absence", "absence", "submit"], ["sick-record", "form", "sk-remove-now"]]) {
    response = gate();
    await sickness.act(action, id);
    const original = { isConnected: true };
    if (submit === "submit") {
      original.closest = selector => selector === "form" ? original : null;
      original.querySelector = selector => fields[selector.slice(1)];
    }
    const pending = sheet.act(submit, original);
    original.isConnected = false;
    const unrelated = { markup: "Unrelated dialog" };
    sheet = unrelated;
    response.resolve({});
    await pending;
    assert.equal(sheet, unrelated);
  }
  assert.deepEqual(notices, ["Saved. The Bradford Factor has been worked out again.", "Sickness record removed."]);
});

test("notification test remains single-flight during redraw and permits a later retry", async () => {
  const admin = source("admin.js");
  const helper = admin.slice(admin.indexOf("  const pendingNotificationTests"), admin.indexOf("  async function act("));
  const messages = [];
  const run = vm.runInNewContext(helper + "\nrunNotificationTest", { toast: message => messages.push(message) });
  const first = { isConnected: true, disabled: false }, replacement = { isConnected: true, disabled: false }, response = gate();
  const pending = run("testemail", first, () => response.promise);
  assert.equal(first.disabled, true);
  await run("testemail", replacement, () => assert.fail("A replacement button must not resend a pending test email"));
  await run("slacktest:cafe:morning", replacement, async () => "different destination");
  first.isConnected = false;
  response.resolve("test email sent");
  await pending;
  await run("testemail", replacement, async () => { throw Error("delivery rejected"); });
  assert.equal(replacement.disabled, false);
  assert.deepEqual(messages, ["different destination", "test email sent", "delivery rejected"]);
});

test("bulk invite reporting separates an off provider from a daily limit", async () => {
  const wholesale = source("wholesale.js"), start = wholesale.indexOf("  async function sendInvites(");
  const logic = wholesale.slice(start, wholesale.indexOf("  // Import from QuickBooks:", start));
  const recipients = Array.from({ length: 26 }, (_, n) => String(n));
  for (const reason of ["off", "limit"]) {
    let calls = 0;
    const notice = await vm.runInNewContext(logic + "\n(async () => inviteSummary(await sendInvites(recipients)))()", {
      recipients, api: async (_method, _path, { customerIds }) => { calls++; return { results: Object.fromEntries(customerIds.map(id => [id, reason])) }; },
    });
    assert.equal(calls, 1);
    if (reason === "off") { assert.match(notice, /1 invite wasn’t attempted.*isn’t configured/); assert.doesNotMatch(notice, /limit|tomorrow/); }
    else { assert.match(notice, /daily|today’s email limit/); assert.doesNotMatch(notice, /isn’t configured/); }
  }
});
