// "Couldn't load" reports for files the site serves normally (the owner's report of 19 Nov 2026: an email system's
// link checker kept failing to load the sign-in pages' stylesheet and logo) are kept and marked, but don't flag the
// Admin Overview; a file the site really doesn't serve still does. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, SETUP_CODE } from "./harness.mjs";

let srv, ADMIN;
const cookieOf = (res) => (res.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)) || "").split(";")[0];
const send = (body) => fetch(`${srv.base}/api/errors`, { method: "POST", headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36" }, body: JSON.stringify(body) });
const overview = async () => (await (await fetch(`${srv.base}/api/admin/overview`, { headers: { cookie: ADMIN } })).json()).attention;
const flagged = async () => (await overview()).some((a) => /errors? on the site in the last day/.test(a.title));

before(async () => {
  srv = await startServer({});
  const r = await fetch(srv.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Will Owner", username: "will", password: "admin-pass-1", code: SETUP_CODE }) });
  ADMIN = cookieOf(r);
});
after(async () => { await srv?.stop(); });

test("a file the site serves isn't flagged; a missing one is", async () => {
  // What the sign-in pages link now: the release copy of the stylesheet, and the ordering logo.
  const html = await (await fetch(srv.base + "/signin")).text();
  const sheet = /href="(\/_releases\/[a-f0-9]{20}\/theme\.css)"/.exec(html)?.[1] || "/theme.css";
  for (const [app, file] of [["signin", sheet], ["wholesale", "/wholesale/images/logo.svg"]]) {
    assert.equal((await send({ app, page: "/signin", message: "Couldn't load " + file })).status, 200);
  }
  assert.equal(await flagged(), false, "nothing to fix");
  // Not a way to probe for other paths: anything that isn't a plain file name is checked as missing.
  await send({ app: "signin", page: "/signin", message: "Couldn't load /../wrangler.jsonc" });
  await send({ app: "diary", page: "/", message: "Couldn't load /diary/not-here.js" });
  assert.equal(await flagged(), true, "a missing file is a real fault");
});

test("cached reporters ignore the browser messaging error while preserving one attributed to site code", async () => {
  const message = "Unhandled: Invalid call to runtime.sendMessage(). Tab not found.";
  const report = { app: "wholesale", page: "/", message };
  assert.equal((await send(report)).status, 204);
  assert.equal((await send({ ...report, detail: "dispatch@safari-web-extension://extension/content.js:1:1" })).status, 204);
  assert.equal((await send({ ...report, detail: "fetchOrder@/wholesale/wholesale.js:12:5" })).status, 200);
  const response = await fetch(srv.base + "/api/admin/activity?kind=errors", { headers: { cookie: ADMIN } });
  const items = (await response.json()).items.filter(row => row.text === message);
  assert.equal(items.length, 1);
  assert.match(items[0].detail, /fetchOrder/);
  assert.doesNotMatch(items[0].where, /browser extension/);
});

test("account-link and OAuth proofs are removed before storage and when showing older diagnostics", async () => {
  const fixture = "sensitive-fixture-value";
  const report = { app: "signin", page: "/signin#invite=" + fixture, message: "Link check /signin?reset=" + fixture,
    detail: "Authorization: Bearer " + fixture + "\nat /callback?code=" + fixture + "&state=" + fixture + "\nat /signin.js?v=abc123:8:9" };
  assert.equal((await send(report)).status, 200);
  const stored = srv.sql("SELECT key,page,message,detail FROM errors WHERE message LIKE 'Link check %'");
  assert.equal(stored.length, 1);
  assert.doesNotMatch(JSON.stringify(stored), /sensitive-fixture-value/);
  assert.match(stored[0].detail, /signin\.js\?v=abc123:8:9/);

  // A row that predates the repair, still inside the retention window.
  const now = Date.now();
  srv.sql("INSERT INTO errors (key,source,app,page,message,detail,ua,first_at,last_at,count) VALUES (" +
    "'old-fixture','page','wholesale','/signin?invite=sensitive-fixture-value','Legacy account link','/signin#token=sensitive-fixture-value',''," + now + "," + now + ",1)");
  const response = await fetch(srv.base + "/api/admin/activity?kind=errors", { headers: { cookie: ADMIN } });
  const entries = (await response.json()).items.filter(row => /Link check|Legacy account link/.test(row.text));
  assert.equal(entries.length, 2);
  assert.doesNotMatch(JSON.stringify(entries), /sensitive-fixture-value/);
  assert.ok(entries.every(entry => entry.report.includes("[redacted]")));

  const recovery = await fetch(srv.base + "/api/auth/recover", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "will", code: "staff-recovery-fixture", password: "unused-fixture-password" }) });
  assert.equal(recovery.status, 403);
  const events = srv.sql("SELECT text FROM audit_log WHERE kind='signin_failed'");
  assert.ok(events.some(row => row.text === "Wrong setup code"));
  assert.doesNotMatch(JSON.stringify(events), /staff-recovery-fixture|unused-fixture-password/);
});
