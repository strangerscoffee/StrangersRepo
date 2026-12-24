// The private staging site (src/staging.ts), as it would be deployed: its one login, cookies kept apart from live's,
// nothing leaving it, the outbox and the jobs page. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { readStagingRelease } from "../scripts/go-live.mjs";
import { ROOT, startServer, SETUP_CODE } from "./harness.mjs";
import { LOGIN, makeLogin, ORIGIN, pair, places, PASSWORD, startStaging } from "./staging-fixture.mjs";

const WRONG = makeLogin().password;

// The module by itself, switched on the way the staging build does it. Its fetch replaces this process's.
const outside = [], realFetch = globalThis.fetch;
globalThis.fetch = async (request) => { outside.push(request); return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }); };
globalThis.STRANGERS_STAGING = true;
const staging = await import("../src/staging.ts");
const guarded = globalThis.fetch;
globalThis.fetch = realFetch;

const HTML = { accept: "text/html,*/*" };
const [LIVE, DEV] = ["live-session-value.secret", "staging-session-value"];
let site, owner, staff; // site: a staging site; owner and staff: Cookie headers with the door open and a session

async function account(username, role) {
  const made = await site.json("POST", ORIGIN + "/api/admin/users", { name: "Sam Example", username, role, password: "temp-pass-1" }, owner);
  assert.equal(made.status, 200, made.raw);
  const own = await site.json("POST", ORIGIN + "/api/auth/change", { username, password: "temp-pass-1", newPassword: "sam-password-1" });
  assert.equal(own.status, 200, own.raw);
  return `${site.door}; ${pair(own.response, "dev_sfbb_session")}`;
}

before(async () => {
  site = await startStaging({ vars: { SLACK_ORDERS_WEBHOOK_URL: "https://hooks.slack.com/services/made/up/hook", QUICKBOOKS_CLIENT_ID: "made-up" } });
  await site.open();
  owner = site.admin;
  staff = await account("sam", "staff");
  await fillState("done");
});
/** As if the sample data had got this far. */
async function fillState(phase, more = {}) {
  const db = await site.db();
  await db.prepare("INSERT INTO staging_seed (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data").bind(JSON.stringify({ phase, unit: 1, total: 2, label: "Rota", at: 1, ...more })).run();
}
after(async () => {
  await site?.stop();
  assert.deepEqual(site?.outside, [], "nothing reached the outside");
});

test("the guard refuses every outside host, naming only the host", async () => {
  const lines = [], warn = console.warn;
  console.warn = (line) => lines.push(line);
  try {
    for (const input of ["https://hooks.slack.com/services/private?token=x", new URL("http://127.0.0.1:9/x"), new Request("https://quickbooks.api.intuit.com/v3/private", { method: "POST", body: "private", headers: { authorization: "Bearer private" } }), "https://api.resend.com/emails/abc", "https://api.resend.com.example.com/emails"]) {
      await assert.rejects(guarded(input, input instanceof Request ? undefined : { headers: { authorization: "private" } }), /Staging can't contact [\w.-]+\. Nothing was sent\./);
    }
    // Reading from Resend is refused too, as is making a connection any other way.
    await assert.rejects(guarded("https://api.resend.com/emails"), /can't contact/);
    assert.throws(() => new WebSocket("wss://example.com/private"), /can't contact/);
    assert.equal(navigator.sendBeacon("https://example.com/private", "private"), false);
  } finally { console.warn = warn; }
  assert.equal(outside.length, 0);
  assert.equal(lines.length, 8);
  assert.doesNotMatch(lines.join(), /private|Bearer|token|\/v3/);
});

test("the allow list is empty, and works by exact host over https without following redirects", async () => {
  assert.deepEqual(staging.ALLOWED_HOSTS, []);
  const warn = console.warn; console.warn = () => {};
  staging.ALLOWED_HOSTS.push("payments.example.com");
  try {
    assert.equal((await guarded("https://payments.example.com/test")).status, 302);
    assert.equal(outside.length, 1); assert.equal(outside[0].redirect, "manual");
    for (const url of ["http://payments.example.com/", "https://payments.example.com:8443/", "https://x.payments.example.com/", "https://payments.example.com.evil.example/"]) await assert.rejects(guarded(url), /can't contact/);
    await assert.rejects(guarded("https://payments.example.com@evil.example/"));
    assert.equal(outside.length, 1);
  } finally { staging.ALLOWED_HOSTS.pop(); console.warn = warn; }
});

test("cookies: only staging's own come in, and they go out under staging's names", () => {
  const { incomingCookies: inward, outgoingCookie: out } = staging;
  assert.equal(inward(`sfbb_session=${LIVE}; dev_sfbb_session=${DEV}; dev_staging_door=x; sf_wholesale_session=live; __Host-sfbb_transfer=live; __Host-dev_strangers_consumer_session=a=b; other=1`),
    `sfbb_session=${DEV}; __Host-strangers_consumer_session=a=b`);
  assert.equal(inward(`sfbb_session=${LIVE}`), ""); assert.equal(inward(null), ""); assert.equal(inward("dev_=x; =y; dev_z"), "");
  // Any page on the live domain can set a plain cookie, so one can't come in as a __Host- or __Secure- cookie.
  assert.equal(inward("dev___Host-staff-passkey-0123=v; __Host-dev___Host-x=1; dev___Secure-x=1; dev___host-x=1; dev_ok=1"), "ok=1");
  const D = "Domain=dev.staffstrangerscoffee.com";
  assert.equal(out(`sfbb_session=v; Path=/; ${D}; Secure`), `dev_sfbb_session=v; Path=/; ${D}; Secure`);
  assert.equal(out("__Host-x=v; Path=/; Secure"), "__Host-dev_x=v; Path=/; Secure");
  for (const domain of ["staffstrangerscoffee.com", ".staffstrangerscoffee.com", "rota.dev.staffstrangerscoffee.com", "strangerscoffee.trade", ""]) assert.equal(out(`sfbb_session=v; Path=/; domain = ${domain}`), null, domain);
  assert.equal(out(`a=v; ${D}; Domain=staffstrangerscoffee.com`), null);
});

test("every address asks for the login: pages get the form, everything else a plain 401", async () => {
  for (const url of [...Object.values(places), ORIGIN + "/coffee/", places.shop + "coffee/p/house-blend/", ORIGIN + "/wholesale/signin", ORIGIN + "/wholesale/privacy", ORIGIN + "/shop", ORIGIN + "/nothing-here"]) {
    const page = await site.fetchAt(url + "?a=1", { cookie: "", headers: HTML }), html = await page.text();
    assert.equal(page.status, 401, url); assert.equal(page.headers.get("location"), null);
    assert.ok(html.includes(`<form method="post" action="/staging/door"><input type="hidden" name="next" value="${url.slice(ORIGIN.length)}?a=1">`), url);
    assert.match(html, /name="username" type="text" value="" autocomplete="username"/); assert.match(html, /name="password" type="password" autocomplete="current-password"/);
    assert.doesNotMatch(html, /<script(?! src="\/staging\/door\.js")/);
    assert.match(page.headers.get("content-security-policy"), /default-src 'none'.*form-action 'self'; .*script-src 'self'$/);
    assert.equal(page.headers.get("cache-control"), "no-store"); assert.equal(page.headers.get("referrer-policy"), "same-origin");
    assert.ok(!html.includes(LOGIN.kept.hash) && !html.includes(LOGIN.kept.salt) && !html.includes(PASSWORD));
  }
  const script = await site.fetchAt(ORIGIN + "/staging/door.js", { cookie: "" }), code = await script.text();
  assert.equal(script.status, 200); assert.match(script.headers.get("content-type"), /^text\/javascript/);
  assert.ok(!code.includes(LOGIN.kept.hash) && !code.includes(LOGIN.kept.salt) && !code.includes(PASSWORD));
  for (const path of ["/api/auth/me", "/api/health", "/_blob/x", "/api/rota/me", "/api/admin/users", "/api/wholesale/session", "/api/retail/products", "/api/account", "/shop/api/retail/products"]) {
    const api = await site.json("GET", ORIGIN + path, undefined, "");
    assert.equal(api.status, 401, path); assert.match(api.raw, /Sign in to staging first/, path); assert.equal(api.response.headers.get("location"), null);
    if (!path.startsWith("/shop/")) assert.equal(api.data.code, "staging_closed", path);
  }
  for (const [path, body] of [["/api/auth/login", { username: "strangers", password: PASSWORD }], ["/api/wholesale/auth/login", { username: "larkspur.hotel", password: PASSWORD }], ["/api/retail/orders", {}], ["/consumer-auth/login", {}], ["/shop/", {}]]) {
    assert.equal((await site.json("POST", ORIGIN + path, body, "")).data.code, "staging_closed", path);
  }
  for (const file of ["/shared/core.js", "/theme.css", "/logo.svg", "/staging/strip.css", "/staging/data.js", "/consumer-preview/assets/style.css", "/consumer-auth/service-key", "/consumer-social/posts", `/consumer-media/${crypto.randomUUID()}`]) assert.equal((await site.fetchAt(ORIGIN + file, { cookie: "" })).status, 401, file);
  // A signed-in session doesn't stand in for the door, nor does a live cookie or a made-up door cookie.
  for (const cookie of [owner.split("; ")[1], `sfbb_session=${LIVE}`, "dev_staging_door=eyJlIjo5OTk5OTk5OTk5OTk5fQ.AAAA", site.door.replace(/.$/, (c) => c === "A" ? "B" : "A").replace("=", "=x")]) {
    assert.equal((await site.json("GET", ORIGIN + "/api/auth/me", undefined, cookie)).data.code, "staging_closed");
  }
});

test("the live connection needs the door open and a staging sign-in", async () => {
  const connect = (cookie) => site.fetchAt(ORIGIN + "/api/live", { cookie, headers: { upgrade: "websocket", origin: ORIGIN } });
  const shut = await connect("");
  assert.equal(shut.status, 401); assert.equal((await shut.json()).code, "staging_closed");
  assert.equal((await connect(site.door)).status, 401);
  const open = await connect(owner);
  assert.equal(open.status, 101);
  const got = []; open.webSocket.accept(); open.webSocket.addEventListener("message", (e) => got.push(String(e.data)));
  const saved = await site.json("POST", ORIGIN + "/api/db/set", { path: "suppliers/s1", data: { name: "Example Supplies" } }, owner);
  assert.equal(saved.status, 200, saved.raw);
  for (let i = 0; i < 60 && !got.some((m) => m.startsWith("{")); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(got.some((m) => m.startsWith("{")), "told about the save");
  open.webSocket.close();
});

test("the door cookie covers all six addresses for 30 days, and only opens a page on staging", async () => {
  const opened = await site.enter(PASSWORD, { next: "/shop/coffee/?size=1" });
  assert.equal(opened.status, 303); assert.equal(opened.headers.get("location"), "/shop/coffee/?size=1");
  const [cookie] = opened.headers.getSetCookie();
  assert.match(cookie, /^dev_staging_door=[\w-]+\.[\w-]+; Path=\/; Domain=dev\.staffstrangerscoffee\.com; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/);
  for (const next of ["https://evil.example/", "//evil.example/", "/\\evil.example", "/api/auth/me", "https://shop.dev.staffstrangerscoffee.com/", "https://staffstrangerscoffee.com/orders", "javascript:alert(1)", "/a/..//evil.example", "/staging/door", ""]) {
    assert.equal((await site.enter(PASSWORD, { next })).headers.get("location"), "/", next);
  }
  assert.equal((await site.enter(PASSWORD, { next: places.rota + "?a=1" })).headers.get("location"), "/rota/?a=1");
  for (const url of Object.values(places)) assert.notEqual((await site.fetchAt(url, { headers: HTML })).status, 401, url);
  // Sent from another page.
  assert.equal((await site.enter(PASSWORD, { headers: { origin: "https://evil.example" } })).status, 403);
  for (const origin of ["https://staffstrangerscoffee.com", "https://shop.dev.staffstrangerscoffee.com", "null"]) assert.equal((await site.enter(PASSWORD, { headers: { origin } })).status, 403, origin);
});

test("signing in at any address opens it, signed in to the site as staging's admin, with staging's own cookies", async () => {
  for (const url of Object.values(places)) {
    const next = url.slice(ORIGIN.length), opened = await site.enter(PASSWORD, { next, headers: { cookie: `sfbb_session=${LIVE}` } }), cookies = opened.headers.getSetCookie();
    assert.equal(opened.status, 303); assert.equal(opened.headers.get("location"), next);
    for (const cookie of cookies) { assert.match(cookie, /^dev_/); assert.ok(!cookie.includes(LIVE)); assert.match(cookie, /; HttpOnly; Secure; SameSite=Lax/); }
    const cookie = pair(opened, "dev_staging_door") + "; " + pair(opened, "dev_sfbb_session");
    const { user, setupNeeded } = (await site.json("GET", ORIGIN + "/api/auth/me", undefined, cookie)).data;
    assert.deepEqual([user.name, user.role, setupNeeded], ["Staging admin", "admin", false], url);
    assert.equal((await site.fetchAt(url, { cookie, headers: HTML })).status, 200, url);
  }
});

test("while staging is part filled, any page its admin opens leads back to the filling", async () => {
  const open = (url, cookie = owner, headers = {}) => site.fetchAt(url, { cookie, headers: { ...HTML, ...headers } });
  const filling = (url) => "/staging/data?next=" + encodeURIComponent(url.slice(ORIGIN.length));
  try {
    for (const phase of ["filling", "clearing"]) {
      await fillState(phase);
      for (const url of [places.diary, places.orders + "?a=1", places.rota, places.admin, places.wholesale, ORIGIN + "/wholesale/signin", places.shop, places.shop + "coffee/"]) {
        const r = await open(url); assert.equal(r.status, 302, url); assert.equal(r.headers.get("location"), filling(url));
      }
    }
    // Nobody else, and nothing but a page someone is looking at.
    assert.equal((await open(ORIGIN + "/", staff)).status, 200);
    assert.equal((await open(ORIGIN + "/wholesale/signin", site.door)).status, 200);
    assert.equal((await open(ORIGIN + "/", owner, { "sec-fetch-dest": "iframe" })).status, 200);
    for (const path of ["/shared/core.js", "/api/auth/me", "/staging/outbox"]) assert.equal((await site.fetchAt(ORIGIN + path, { cookie: owner })).status, 200, path);
    // One that stopped at a problem lets them out to put it right.
    await fillState("filling", { failed: true });
    assert.equal((await open(places.admin)).status, 200);
  } finally { await fillState("done"); }
  assert.equal((await open(ORIGIN + "/")).status, 200);
});

test("the ordering site's sign-in says which login to use on staging", async () => {
  const html = await (await site.fetchAt(ORIGIN + "/wholesale/signin", { headers: HTML })).text();
  assert.match(html, /On staging, sign in as <strong>larkspur\.hotel<\/strong> with staging’s password\. <a href="https:\/\/dev\.staffstrangerscoffee\.com\/staging\/data">More businesses<\/a>/);
  assert.doesNotMatch(await (await site.fetchAt(ORIGIN + "/signin", { headers: HTML })).text(), /larkspur/);
});

test("the password is taken however it was typed, and nothing else opens staging", async () => {
  const plain = PASSWORD.replaceAll("-", "");
  for (const typed of [PASSWORD, plain, PASSWORD.toUpperCase(), ` ${PASSWORD}\n`, PASSWORD.replaceAll("-", " "), PASSWORD.replaceAll("-", "\u2013"), plain[0].toUpperCase() + plain.slice(1) + " "]) {
    assert.equal((await site.enter(typed)).status, 303, "typed another way");
  }
  assert.equal((await site.enter(PASSWORD, { username: " Strangers " })).status, 303);
  const from = { headers: { "cf-connecting-ip": "192.0.2.9" } };
  for (const typed of ["", "-", PASSWORD + "x", PASSWORD.slice(0, -1), LOGIN.kept.hash, LOGIN.kept.salt, WRONG]) assert.equal((await site.enter(typed, from)).status, 401);
  for (const username of ["", "strangers2", "admin", "sam"]) assert.equal((await site.enter(PASSWORD, { ...from, username })).status, 401, username);
  const wrong = await site.enter(WRONG, { ...from, username: '"><b>', next: "/orders" }), html = await wrong.text();
  assert.match(html, /That username or password isn&#39;t right\./); assert.match(html, /value="&#34;&#62;&#60;b&#62;"/); assert.match(html, /name="next" value="\/orders"/);
  assert.ok(!html.includes(WRONG)); assert.deepEqual(wrong.headers.getSetCookie(), []);
});

test("the closed page says which commit staging is serving, and the go-live check reads it from outside", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "strangers-staging-assets-")), commit = "0123abcd".repeat(5);
  await mkdir(join(folder, "_releases"));
  await writeFile(join(folder, "_releases/manifest.json"), JSON.stringify({ source: commit, current: "x", files: [] }));
  const released = await startStaging({ assets: folder });
  t.after(async () => { await released.stop(); await rm(folder, { recursive: true, force: true }); });
  const ask = (url, { method, headers }) => released.fetchAt(String(url), { method, headers, cookie: "" });
  assert.equal(await readStagingRelease(ORIGIN, ask), commit);
  // Files that were never put through the build.
  const plain = await mkdtemp(join(tmpdir(), "strangers-staging-plain-"));
  await writeFile(join(plain, "robots.txt"), "");
  const unmarked = await startStaging({ assets: plain });
  t.after(async () => { await unmarked.stop(); await rm(plain, { recursive: true, force: true }); });
  await assert.rejects(readStagingRelease(ORIGIN, (url, { headers }) => unmarked.fetchAt(String(url), { headers, cookie: "" })), /doesn't say which version/);
  await released.setLogin({});
  await assert.rejects(readStagingRelease(ORIGIN, ask), /closed or unavailable/);
});

test("staging's admin is made once, and put right at the next sign-in whatever happened to it", async (t) => {
  const fresh = await startStaging();
  t.after(() => fresh.stop());
  const db = await fresh.db(), admins = async () => (await db.prepare("SELECT * FROM users WHERE username='strangers' OR name_key='staging admin'").all()).results;
  const login = (body) => fresh.json("POST", ORIGIN + "/api/auth/login", { username: "strangers", password: PASSWORD, ...body });
  assert.equal((await fresh.json("POST", ORIGIN + "/api/auth/setup", { name: "Someone", username: "someone", password: "made-up-password" }, "")).data.code, "staging_closed");
  // Everyone's first visit at once.
  const opened = await Promise.all(Array.from({ length: 6 }, () => fresh.enter(PASSWORD)));
  assert.deepEqual(opened.map((r) => r.status), Array(6).fill(303));
  assert.equal((await admins()).length, 1); assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM users").first()).n, 1);
  await fresh.open();
  const [{ id }] = await admins(), path = ORIGIN + "/api/admin/users/" + id;

  // No setup or recovery form or route: there is nothing to set up.
  for (const route of ["setup", "recover"]) for (const code of [undefined, "", SETUP_CODE, PASSWORD]) {
    const r = await fresh.json("POST", ORIGIN + "/api/auth/" + route, { name: "Someone", username: "strangers", password: "made-up-password", code });
    assert.equal(r.status, 403); assert.match(r.data.message, /one built-in admin/);
  }
  assert.match(await (await fresh.fetchAt(ORIGIN + "/signin", { headers: HTML })).text(), /<button[^>]*data-go="recover"[^>]* hidden="?"?[^>]*>/);

  // A tester changes its password, name, username and role, switches it off, and gives its name to someone else.
  const other = await fresh.json("POST", ORIGIN + "/api/admin/users", { name: "Other Admin", username: "other", role: "admin", password: "temp-pass-1" }, fresh.admin);
  assert.equal(other.status, 200, other.raw);
  const mine = await fresh.json("POST", ORIGIN + "/api/auth/change", { username: "other", password: "temp-pass-1", newPassword: "other-password-1" }), theirs = fresh.door + "; " + pair(mine.response, "dev_sfbb_session");
  const changed = await fresh.json("PATCH", path, { password: "something-else-1", name: "Renamed", username: "renamed", role: "staff", active: false }, theirs);
  assert.equal(changed.status, 200, changed.raw);
  for (const body of [{ name: "Staging admin", username: "strangers", role: "staff", password: "temp-pass-2" }]) assert.equal((await fresh.json("POST", ORIGIN + "/api/admin/users", body, theirs)).status, 200);
  assert.equal((await fresh.json("GET", ORIGIN + "/api/auth/me", undefined, fresh.admin)).data.user, null);
  const back = await login({ password: PASSWORD.toUpperCase().replaceAll("-", "") }); // Staff Login takes it the same ways
  assert.equal(back.status, 200, back.raw); assert.equal(back.data.user.role, "admin"); assert.equal(back.data.user.id, id);
  const [row, ...more] = await admins();
  assert.deepEqual([row.id, row.name, row.username, row.role, row.active, row.must_change, row.pin_hash, row.pin_salt, more.length], [id, "Staging admin", "strangers", "admin", 1, 0, LOGIN.kept.hash, LOGIN.kept.salt, 0]);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM users").first()).n, 3, "nobody else is lost");

  // Its name and username taken again and again, by made-up people whose ids all start the same.
  for (const n of [1, 2, 3]) await db.prepare("INSERT INTO users (id,name,name_key,username,role,pin_hash,pin_salt,created_at,updated_at) VALUES (?,?,?,?,'staff','x','y',1,1)").bind("5a3b1e00000000000000000" + n, "Made Up " + n, "made up " + n, "made.up" + n).run();
  for (const n of [1, 2, 3]) {
    await db.prepare("UPDATE users SET name='Boss', name_key='boss', username='boss' WHERE id=?").bind(id).run();
    await db.prepare("UPDATE users SET name='Staging admin', name_key='staging admin', username='strangers' WHERE id=?").bind("5a3b1e00000000000000000" + n).run();
    assert.equal((await fresh.enter(PASSWORD)).status, 303, "time " + n);
    assert.deepEqual((await admins()).map((r) => r.id), [id]);
  }
  for (const r of (await db.prepare("SELECT name, name_key, username FROM users WHERE id LIKE '5a3b1e%'").all()).results) {
    assert.match(r.name, /^Staging admin [0-9a-f]{8}$/); assert.equal(r.name_key, r.name.toLowerCase()); assert.match(r.username, /^strangers-[0-9a-f]{8}$/);
  }

  // Its own password changed on the sign-in page, and locked out by wrong ones: the built-in one still works.
  assert.equal((await fresh.json("POST", ORIGIN + "/api/auth/change", { username: "strangers", password: PASSWORD, newPassword: "a-tester-chose-1" })).status, 200);
  assert.equal((await login()).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await login({ password: "wrong-password" })).status, i < 4 ? 401 : 423);
  assert.equal((await login({ password: "a-tester-chose-1" })).status, 423);
  assert.equal((await login()).status, 200);
  assert.equal((await fresh.enter(PASSWORD)).status, 303);
});

test("wrong passwords are limited for each IP address, and right ones don't count", async () => {
  const from = (ip) => ({ headers: { "cf-connecting-ip": ip } });
  for (let i = 0; i < 35; i++) assert.equal((await site.enter(PASSWORD, from("192.0.2.1"))).status, 303);
  const wrong = await site.enter(WRONG, from("192.0.2.2"));
  assert.equal(wrong.status, 401); assert.match(await wrong.text(), /isn&#39;t right/); assert.deepEqual(wrong.headers.getSetCookie(), []);
  const guesses = await Promise.all(Array.from({ length: 34 }, () => site.enter(WRONG, from("192.0.2.2"))));
  assert.equal(guesses.filter((r) => r.status === 401).length, 29, "30 in all");
  const limited = await site.enter(PASSWORD, from("192.0.2.2"));
  assert.equal(limited.status, 429); assert.match(await limited.text(), /Wait 15 minutes/);
  assert.equal((await site.enter(PASSWORD, from("192.0.2.3"))).status, 303);
});

test("one IPv6 connection's many addresses share a limit, and so do wrong passwords from everywhere", async () => {
  const from = (ip) => ({ headers: { "cf-connecting-ip": ip } }), db = await site.db();
  // Tries from the tests before this one can be in the quarter-hour before it.
  await db.prepare("DELETE FROM rate_limits WHERE ip = 'login:staging-door:everyone'").run();
  const wrong = await Promise.all(Array.from({ length: 40 }, (_, i) => site.enter(WRONG, from(`2001:db8:0:1::${(i + 1).toString(16)}`))));
  assert.equal(wrong.filter((r) => r.status === 401).length, 30, "30 for the connection");
  assert.equal((await site.enter(PASSWORD, from("2001:0db8:0000:0001:aaaa:bbbb:cccc:dddd"))).status, 429, "the same one, written in full");
  assert.equal((await site.enter(PASSWORD, from("2001:db8::1"))).status, 303, "another connection");

  const left = async () => (await db.prepare("SELECT SUM(n) AS n FROM rate_limits WHERE ip = 'login:staging-door:everyone'").first()).n;
  const before = await left();
  assert.ok(before >= 30);
  assert.equal((await site.enter(PASSWORD, from("192.0.2.4"))).status, 303);
  assert.equal(await left(), before, "right ones don't count");
  // Enough wrong ones to use this up would take hundreds of connections, so nobody is easily kept out.
  await db.prepare("UPDATE rate_limits SET n = 4000 WHERE ip = 'login:staging-door:everyone'").run();
  assert.equal((await site.enter(PASSWORD, from("192.0.2.4"))).status, 303);
  await db.prepare("UPDATE rate_limits SET n = 5000 WHERE ip = 'login:staging-door:everyone'").run();
  try {
    assert.equal((await site.enter(WRONG, from("192.0.2.5"))).status, 429);
    assert.equal(await left(), 5000);
    assert.equal((await site.json("GET", ORIGIN + "/api/auth/me", undefined, owner)).status, 200, "anyone already in stays in");
    const { n } = await db.prepare("SELECT COALESCE(SUM(n), 0) AS n FROM rate_limits WHERE ip = 'login:staging-door:192.0.2.5'").first();
    assert.equal(n, 0, "refused before it was checked, so it doesn't count against that address");
  } finally { await db.prepare("DELETE FROM rate_limits WHERE ip = 'login:staging-door:everyone'").run(); }
});

// Every link and form of a page that leads to one of the live site's own addresses.
const toLive = (html) => [...html.matchAll(/\s(?:href|action)="(https?:\/\/[^"]*)"/g)].map(([, url]) => url).filter((url) => /(?:^|\.)(?:staff)?strangerscoffee\.(?:com|trade)$/.test(new URL(url).hostname) && !/(?:^|\.)dev\.staffstrangerscoffee\.com$/.test(new URL(url).hostname));

test("links written into the pages stay on staging", async () => {
  const get = async (url) => (await site.fetchAt(url, { cookie: owner, headers: HTML })).text();
  // These have one on live, which is what makes this worth checking.
  const file = (path) => readFile(`${ROOT}/public/${path}/index.html`, "utf8");
  for (const path of ["consumer-preview/contact", "consumer-preview/product", "wholesale"]) assert.ok(toLive(await file(path)).length, path);
  const contact = await get(places.shop + "contact/");
  assert.match(contact, /<a href="https:\/\/dev\.staffstrangerscoffee\.com\/shop\/contact"[^>]*>the shop’s contact form<\/a>/);
  for (const url of [...Object.values(places), places.shop + "contact/", places.shop + "coffee/", places.shop + "coffee/p/online-gift-card/", ORIGIN + "/wholesale/signin", ORIGIN + "/wholesale/terms", ORIGIN + "/wholesale/privacy"]) {
    const html = await get(url);
    assert.match(html, /id="sc-staging"/, url); assert.deepEqual(toLive(html), [], url);
  }
});

test("each live address has its place on staging, and other links are left alone", () => {
  const { stagingLink } = staging;
  for (const [live, ours] of [
    ["https://strangerscoffee.com/coffee/p/house-blend?a=1#b", places.shop + "coffee/p/house-blend?a=1#b"], ["http://www.strangerscoffee.com", places.shop],
    ["https://strangerscoffee.com/consumer-preview/assets/style.css", ORIGIN + "/consumer-preview/assets/style.css"], ["https://strangerscoffee.com/shop/coffee/", places.shop + "shop/coffee/"],
    ["https://strangerscoffee.trade/signin?next=%2F", ORIGIN + "/wholesale/signin?next=%2F"], ["https://strangerscoffee.trade/terms", ORIGIN + "/wholesale/terms"], ["https://strangerscoffee.trade/wholesale/privacy", ORIGIN + "/wholesale/privacy"],
    ["https://rota.staffstrangerscoffee.com/#hols", places.rota + "#hols"], ["https://admin.staffstrangerscoffee.com/admin", places.admin],
    ["https://preview.staffstrangerscoffee.com/checkout/", places.shop + "checkout/"], ["https://strangerscoffee.trade/#orders", places.wholesale + "#orders"],
    ["https://www.strangerscoffee.trade/", places.wholesale], ["//staffstrangerscoffee.com/orders", ORIGIN + "/orders"],
    ["https://rota.staffstrangerscoffee.com/", places.rota], ["HTTPS://Admin.StaffStrangersCoffee.com/#people", places.admin + "#people"],
  ]) assert.equal(stagingLink(live), ours, live);
  for (const other of [...Object.values(places), "https://shop.dev.staffstrangerscoffee.com/", "/contact/", "#x", "", "mailto:sales@strangerscoffee.com", "https://www.instagram.com/strangerscoffee/", "https://strangerscoffee.com.example.com/", "https://[bad"]) assert.equal(stagingLink(other), null, other);
});

test("links in the messages to customers lead to the shop's pages, ordering and Admin's pictures on staging", async () => {
  const { outputFiles: [bundle] } = await build({ absWorkingDir: ROOT, entryPoints: ["src/crmMessages.ts"], bundle: true, write: false, format: "esm", define: { STRANGERS_STAGING: "true" } });
  let messages;
  try { messages = await import("data:text/javascript;base64," + Buffer.from(bundle.contents).toString("base64")); }
  finally { globalThis.fetch = realFetch; }
  const { crmOccasions, crmExampleContext, renderCrmMessage } = messages, seen = new Set();
  for (const { id, channels } of crmOccasions) for (const channel of channels) for (const context of [crmExampleContext(id), {}]) {
    const { text, html = "" } = renderCrmMessage(id, channel, context);
    for (const [link] of (text + "\n" + html).matchAll(/https?:\/\/[^\s"<>]+/g)) {
      const { origin, pathname } = new URL(link.replaceAll("&amp;", "&"));
      assert.equal(origin, ORIGIN, `${link} in ${id} ${channel}`);
      assert.match(pathname, /^\/(?:shop\/(?:coffee|brewguides|cart|account)(?:\/.*)?|wholesale\/|admin\/crm-media\/[\w-]+\.(?:png|jpg)|crm\/unsubscribe)$/, `${link} in ${id} ${channel}`);
      seen.add(pathname);
    }
  }
  for (const path of ["/shop/coffee", "/shop/coffee/p/house-blend", "/shop/brewguides", "/shop/account/", "/wholesale/", "/admin/crm-media/mark.png"]) assert.ok(seen.has(path), path);
});

test("the shop is all under /shop: its pages, code, pictures and data", async () => {
  const get = (path, cookie = site.door, headers = HTML) => site.fetchAt(ORIGIN + path, { cookie, headers });
  const files = new Set();
  for (const path of ["/shop/", "/shop/coffee/", "/shop/coffee/p/online-gift-card/", "/shop/contact/", "/shop/checkout/", "/shop/about/", "/shop/account/", "/shop/privacy-policy/"]) {
    const page = await get(path), html = await page.text();
    assert.equal(page.status, 200, path + " " + page.headers.get("location")); assert.match(html, /<html[^>]* data-shop-base="\/shop"/, path);
    assert.ok(!html.includes("shop.dev.staffstrangerscoffee.com"), path + " never names the shop's inside address");
    // Every link to the shop itself stays under /shop, and leads somewhere.
    for (const [, tag, href] of html.matchAll(/<(a|area|form)\b[^>]*?\s(?:href|action)="(\/[^/"][^"]*|\/)"/g)) {
      if (!/^\/(?:staging|consumer-(?:auth|preview))\//.test(href)) assert.ok(href.startsWith("/shop/"), `${path}: <${tag}> ${href}`);
    }
    for (const [, link] of html.matchAll(/<(?:script|img|source|link)\b[^>]*?\s(?:src|href)="(\/[^/"][^"]*)"/g)) if (!/^\/shop\/(?:[a-z-]+\/)*(?:p\/[\w-]+\/?)?$/.test(link)) files.add(link);
  }
  assert.ok(files.size > 10);
  for (const file of files) {
    const r = await get(file.replaceAll("&amp;", "&"), site.door, {}); assert.equal(r.status, 200, file); assert.doesNotMatch(r.headers.get("content-type"), /text\/html/, file);
  }
  // Only the shop's pages say where the shop is.
  for (const url of [places.diary, places.orders, places.admin, places.wholesale]) assert.doesNotMatch(await (await site.fetchAt(url, { cookie: owner, headers: HTML })).text(), /data-shop-base/, url);
  assert.equal((await get("/shop/nothing-here")).status, 404);
  // No other part of the site is under /shop.
  for (const path of ["/shop/orders", "/shop/rota/", "/shop/admin", "/shop/wholesale/", "/shop/api/admin/users", "/shop/api/db/get"]) assert.notEqual((await get(path, owner)).status, 200, path);
});

test("the shop's old places lead to /shop, keeping what was asked for", async () => {
  const go = async (path, init = {}) => { const r = await site.fetchAt(ORIGIN + path, { headers: HTML, ...init }); return [r.status, r.headers.get("location")]; };
  for (const [path, to] of [["/shop?a=1", "/shop/?a=1"], ["/coffee/?size=1kg&a=b%20c", "/shop/coffee/?size=1kg&a=b%20c"], ["/coffee", "/shop/coffee"], ["/coffee/p/house-blend/", "/shop/coffee/p/house-blend/"],
    ["/checkout/", "/shop/checkout/"], ["/account/?signin=1", "/shop/account/?signin=1"], ["/contact", "/shop/contact"], ["/about/", "/shop/about/"], ["/location/", "/shop/location/"], ["/brewguides/v60", "/shop/brewguides/v60"], ["/shipping/", "/shop/shipping/"], ["/privacy-policy/", "/shop/privacy-policy/"], ["/terms-conditions/", "/shop/terms-conditions/"], ["/pages/any", "/shop/pages/any"]]) assert.deepEqual(await go(path), [302, to], path);
  assert.deepEqual(await go("/coffee/", { method: "HEAD" }), [302, "/shop/coffee/"]);
  // The shop's own redirects stay under /shop, and end at a page.
  for (const start of ["/shop/coffee", "/shop/contact", "/shop/shop/coffee/", "/shop/coffee/p/online-gift-card"]) {
    let at = start, r;
    for (let i = 0; i < 5; i++) {
      r = await site.fetchAt(ORIGIN + at, { headers: HTML });
      if (r.status < 300 || r.status > 399) break;
      const next = new URL(r.headers.get("location"), ORIGIN + at); assert.equal(next.origin, ORIGIN, at); at = next.pathname + next.search; assert.match(at, /^\/shop\//, start);
    }
    assert.equal(r.status, 200, `${start} ends at ${at}`);
  }
  // The diary keeps the front page, and pages with names a little like the shop's are left alone.
  assert.equal((await site.fetchAt(ORIGIN + "/", { cookie: owner, headers: HTML })).status, 200);
  for (const path of ["/coffeeshop", "/accounts", "/shops/", "/contacts"]) assert.doesNotMatch((await go(path))[1] ?? "", /^\/shop/, path);
});

test("the shop's data takes a save from staging's own pages and from nowhere else", async () => {
  const save = (origin, path = "/api/retail/support") => site.json("POST", ORIGIN + path, {}, site.door, { origin, referer: origin + "/shop/contact/" });
  const own = await save(ORIGIN);
  assert.notEqual(own.status, 403, own.raw);
  for (const origin of ["https://evil.example", "https://staffstrangerscoffee.com", "https://strangerscoffee.com", "https://preview.staffstrangerscoffee.com", "https://shop.dev.staffstrangerscoffee.com", "null"]) {
    const r = await site.json("POST", ORIGIN + "/api/retail/support", {}, site.door, { origin }); assert.equal(r.status, 403, origin + r.raw);
  }
  // Ordering's and the staff site's own data see the address as it is.
  assert.equal((await site.json("POST", ORIGIN + "/api/wholesale/auth/login", { username: "nobody", password: "made-up-password" })).status, 401);
  assert.equal((await site.json("POST", ORIGIN + "/api/wholesale/auth/login", { username: "nobody", password: "made-up-password" }, site.door, { origin: "https://shop.dev.staffstrangerscoffee.com" })).status, 403);
});

test("robots are told to stay out, everywhere", async () => {
  const robots = await site.fetchAt(ORIGIN + "/robots.txt", { cookie: "" });
  assert.equal(await robots.text(), "User-agent: *\nDisallow: /\n");
  for (const url of [...Object.values(places), places.shop + "robots.txt", places.shop + "sitemap.xml", places.shop + "nothing-here", ...["/robots.txt", "/coffee/", "/shared/core.js", "/api/auth/me", "/api/retail/products", "/nothing-here"].map((path) => ORIGIN + path)]) {
    for (const cookie of ["", owner]) assert.equal((await site.fetchAt(url, { cookie, headers: HTML })).headers.get("x-robots-tag"), "noindex, nofollow", url);
  }
});

test("other addresses and plain http aren't served", async () => {
  // Staging's own old addresses and the shop's inside one among them, whatever is asked for and whoever asks.
  for (const host of ["strangers-staging.example.workers.dev", "staffstrangerscoffee.com", "strangerscoffee.trade", ...["rota", "admin", "trade", "shop", "www"].map((name) => name + ".dev.staffstrangerscoffee.com")]) {
    for (const path of ["/", "/shop/", "/api/auth/me", "/robots.txt", "/staging/data"]) for (const cookie of ["", owner]) {
      const response = await site.fetchAt("https://" + host + path, { cookie, headers: HTML });
      assert.equal(response.status, 404, host + path); assert.equal(await response.text(), "Not a staging address."); assert.deepEqual(response.headers.getSetCookie(), []);
    }
    assert.equal((await site.enter(PASSWORD, { origin: "https://" + host })).status, 404, host);
  }
  const http = await site.fetchAt("http://dev.staffstrangerscoffee.com/orders?x=1", { cookie: "" });
  assert.equal(http.status, 301); assert.equal(http.headers.get("location"), "https://dev.staffstrangerscoffee.com/orders?x=1");
});

test("a live session cookie beside a staging one is ignored, and signing in or out never touches live's", async () => {
  const [door, session] = owner.split("; ");
  for (const cookie of [`sfbb_session=${LIVE}; ${owner}`, `${owner}; sfbb_session=${LIVE}`]) {
    const me = await site.json("GET", ORIGIN + "/api/auth/me", undefined, cookie);
    assert.equal(me.data.user?.name, "Staging admin", me.raw);
  }
  assert.equal((await site.json("GET", ORIGIN + "/api/auth/me", undefined, `${door}; sfbb_session=${LIVE}`)).data.user ?? null, null);
  // Even a real staging session under the live name isn't taken.
  assert.equal((await site.json("GET", ORIGIN + "/api/auth/me", undefined, `${door}; ${session.replace("dev_", "")}`)).data.user ?? null, null);
  const signedIn = await site.json("POST", ORIGIN + "/api/auth/login", { username: "strangers", password: PASSWORD }, `${door}; sfbb_session=${LIVE}`);
  const out = await site.json("POST", ORIGIN + "/api/auth/logout", {}, `${door}; ${pair(signedIn.response, "dev_sfbb_session")}; sfbb_session=${LIVE}`);
  assert.equal(out.status, 200, out.raw);
  for (const { response } of [signedIn, out]) {
    const cookies = response.headers.getSetCookie();
    assert.ok(cookies.length);
    for (const cookie of cookies) {
      assert.match(cookie, /^(?:__Host-)?dev_/); assert.ok(!cookie.includes(LIVE));
      for (const domain of cookie.match(/Domain=[^;]*/gi) ?? []) assert.equal(domain, "Domain=dev.staffstrangerscoffee.com");
    }
  }
  assert.ok(!site.logs.join("\n").includes(LIVE), "never logged");
});

test("each of the six addresses opens its own part of the site, for one staff sign-in", async () => {
  const title = async (url, cookie = owner) => { const r = await site.fetchAt(url, { cookie, headers: HTML }); assert.equal(r.status, 200, url + " " + r.headers.get("location")); return /<title>([^<]*)<\/title>/.exec(await r.text())[1]; };
  for (const [name, is] of Object.entries({ diary: /- Staff$/, orders: /Orders &amp; dispatch$/, rota: /- Rota$/, admin: /- Admin$/, wholesale: /^Strangers Wholesale$/, shop: /^Speciality coffee roasters/ })) assert.match(await title(places[name]), is, name);
  assert.equal(new Set(await Promise.all(Object.values(places).map((url) => title(url)))).size, 6, "six different pages");
  assert.match(await title(ORIGIN + "/wholesale/signin", site.door), /Wholesale/); assert.match(await title(ORIGIN + "/wholesale/privacy", site.door), /Privacy/i); assert.match(await title(ORIGIN + "/wholesale/terms", site.door), /Terms/i);
  // Signed out, staff pages lead to staging's own sign-in and back. Ordering has its own.
  for (const [url, to] of [[places.diary, "/signin"], [places.orders, "/signin"], [places.rota, "/signin"], [places.admin, "/signin"], [places.wholesale, "/wholesale/signin"]]) {
    const { status, headers } = await site.fetchAt(url, { headers: HTML });
    assert.equal(status, 302, url); assert.match(headers.get("location"), new RegExp("^" + to + "(?:\\?|$)"), url);
  }
  // Each part's data answers here too.
  for (const path of ["/api/auth/me", "/api/rota/me", "/api/admin/users", "/api/staff-orders/orders", "/api/wholesale/session"]) assert.equal((await site.json("GET", ORIGIN + path, undefined, owner)).status, 200, path);
  // Admin's shop editor loads its own copies of the shop's files, for admins only.
  for (const file of ["editor-model.js", "style.css", "roastery.webp"]) {
    const get = async (cookie) => { const r = await site.fetchAt(ORIGIN + "/api/admin/consumer/editor/assets/" + file, { cookie }); return [r.status, r.headers.get("content-type")]; };
    const [status, type] = await get(owner); assert.equal(status, 200, file); assert.match(type, /^(?:text\/(?:javascript|css)|image\/webp)/, file);
    assert.deepEqual([(await get(staff))[0], (await get(site.door))[0]], [403, 401], file);
  }
});

test("pages carry the marker and staging's names, but not in a frame or for a script", async () => {
  const get = async (url, dest = "document") => (await site.fetchAt(url, { cookie: owner, headers: { ...HTML, "sec-fetch-dest": dest } })).text();
  for (const url of [...Object.values(places), ORIGIN + "/wholesale/signin"]) {
    const html = await get(url);
    assert.equal(html.match(/id="sc-staging"/g)?.length, 1, url);
    assert.match(html, /<html[^>]* data-cookie-prefix="dev_"/); assert.match(html, /<body[^>]*><div id="sc-staging"/);
    for (const to of [...Object.values(places), ORIGIN + "/staging/outbox", ORIGIN + "/staging/data"]) assert.ok(html.includes(`href="${to}"`), url + " links " + to);
    const framed = await get(url, "iframe");
    assert.doesNotMatch(framed, /sc-staging|strip\.css/); assert.match(framed, /data-cookie-prefix="dev_"/);
    assert.doesNotMatch(await get(url, "empty"), /sc-staging/);
  }
  const diary = await site.fetchAt(ORIGIN + "/", { cookie: owner, headers: HTML });
  assert.match(diary.headers.get("content-security-policy"), /script-src 'self';/); assert.equal(diary.headers.get("etag"), null);
  assert.match(await diary.text(), /\/_releases\/[0-9a-f]{20}\/shared\/core\.js|\/shared\/core\.js\?v=/, "fingerprints still work");
  const css = await site.fetchAt(ORIGIN + "/staging/strip.css");
  assert.match(css.headers.get("content-type"), /text\/css/); assert.match(await css.text(), /@media not print/);
});

test("emails go to the outbox, which only a staging admin can read", async () => {
  const sent = await site.json("POST", ORIGIN + "/api/admin/wholesale/order-emails/test", {}, owner);
  assert.equal(sent.status, 200, sent.raw);
  const list = await site.fetchAt(ORIGIN + "/staging/outbox", { cookie: owner, headers: HTML });
  assert.equal(list.status, 200);
  const html = await list.text();
  const [, id] = /\/staging\/outbox\/(staging-[\w-]+)/.exec(html); assert.match(html, /Test order/);
  const message = await (await site.fetchAt(`${ORIGIN}/staging/outbox/${id}`, { cookie: owner, headers: HTML })).text();
  assert.match(message, /<dt>To<\/dt><dd>/); assert.match(message, /See it as designed/);
  assert.match(message, /https:\/\/dev\.staffstrangerscoffee\.com\/orders/, "its links stay on staging"); assert.doesNotMatch(message, /https:\/\/staffstrangerscoffee\.com/);
  const designed = await site.fetchAt(`${ORIGIN}/staging/outbox/${id}/html`, { cookie: owner, headers: HTML });
  const csp = designed.headers.get("content-security-policy");
  assert.match(csp, /default-src 'none'/); assert.match(csp, /sandbox/); assert.doesNotMatch(csp, /allow-scripts|allow-same-origin/);
  assert.doesNotMatch(await designed.text(), /sc-staging/);

  for (const path of ["/staging/outbox", `/staging/outbox/${id}`, `/staging/outbox/${id}/html`, "/staging/jobs"]) {
    assert.equal((await site.fetchAt(ORIGIN + path, { cookie: staff, headers: HTML })).status, 403, path);
    assert.equal((await site.fetchAt(ORIGIN + path, { headers: HTML })).headers.get("location"), "/signin?next=" + encodeURIComponent(path));
  }
  assert.equal((await site.fetchAt(ORIGIN + "/staging/outbox/staging-" + crypto.randomUUID(), { cookie: owner })).status, 404);
  assert.equal((await site.fetchAt(ORIGIN + "/staging/nothing", { cookie: owner })).status, 404);
});

test("in the Workers runtime: Resend's answers, repeats kept once, and no other way out", async () => {
  // A Worker that only tries things, behind the same door as the site.
  const { outputFiles: [bundle] } = await build({
    stdin: { resolveDir: ROOT + "/src", loader: "ts", contents: `import { stagingSite } from "./staging";
      const tried = async (name, run) => { try { const r = await run(); return [name, r instanceof Response ? r.status : typeof r]; } catch (e) { return [name, e.message]; } };
      export default stagingSite({ async fetch(req, env) {
        if (new URL(req.url).pathname === "/ways") return Response.json(Object.fromEntries(await Promise.all([
          tried("fetch", () => fetch("https://example.com/private")),
          tried("upgrade", () => fetch("https://example.com/private", { headers: { upgrade: "websocket" } })),
          tried("socket", () => new WebSocket("wss://example.com/private")),
          tried("events", () => new EventSource("https://example.com/private")),
          tried("pair", () => new WebSocketPair()),
          tried("binding", () => env.ASSETS.fetch("https://assets/logo.svg")),
        ])));
        return fetch("https://api.resend.com" + new URL(req.url).pathname, { method: "POST", headers: req.headers, body: await req.text() });
      } }, { sampleData: async () => ({ seedStatus: async () => ({ phase: "done" }) }) });` },
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2022", external: ["cloudflare:*"], define: { STRANGERS_STAGING: "true" },
  });
  const outside = [];
  const runtime = new Miniflare({ host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false }, handleStructuredLogs() {}, workers: [{
    config: { name: "ways-out", compatibilityDate: "2026-10-01", manifest: { modulesRoot: ROOT, mainModule: "ways.mjs", modules: { "ways.mjs": { type: "esm", contents: bundle.text } } },
      assets: { directory: ROOT + "/public", runWorkerFirst: true, hasUserWorker: true }, env: { ASSETS: { type: "assets" }, DB: { type: "d1", name: "ways" }, STAGING_LOGIN_SALT: { type: "text", value: LOGIN.kept.salt }, STAGING_LOGIN_HASH: { type: "text", value: LOGIN.kept.hash } } },
    dev: { outboundService: { type: "fetcher", handler(request) { outside.push(request.url); throw new Error("outside"); } } },
  }] });
  try {
    const at = ORIGIN;
    const door = await runtime.dispatchFetch(at + "/staging/door", { method: "POST", redirect: "manual", headers: { origin: at, "content-type": "application/x-www-form-urlencoded" }, body: "username=strangers&password=" + PASSWORD });
    const cookie = pair(door, "dev_staging_door"); assert.ok(cookie);
    const refused = (host) => `Staging can't contact ${host}. Nothing was sent.`;
    assert.deepEqual(await (await runtime.dispatchFetch(at + "/ways", { headers: { cookie } })).json(), {
      fetch: refused("example.com"), upgrade: refused("example.com"), socket: refused("WebSocket"), events: refused("EventSource"), pair: "object", binding: 200,
    });
    const send = async (path, body, key) => { const r = await runtime.dispatchFetch(at + path, { method: "POST", headers: { cookie, "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
    const mail = { from: "Site <site@example.com>", to: "sam@example.com", subject: "Hello", text: "Hi", attachments: [{ filename: "note.pdf", content: "AAAA" }] };
    const [status, { id }] = await send("/emails", mail, "one");
    assert.equal(status, 200); assert.match(id, /^staging-[0-9a-f-]{36}$/);
    assert.deepEqual(await send("/emails", mail, "one"), [200, { id }], "the same key is the same email");
    assert.notEqual((await send("/emails", mail))[1].id, (await send("/emails", mail))[1].id);
    const [, batch] = await send("/emails/batch", [mail, mail], "two");
    assert.equal(new Set(batch.data.map((m) => m.id)).size, 2);
    for (const bad of [{}, [], null, { ...mail, to: "" }, [mail, null]]) assert.equal((await send("/emails", bad))[0], 422);
    const { results } = await (await runtime.getD1Database("DB")).prepare("SELECT data FROM staging_outbox").all();
    assert.equal(results.length, 5);
    assert.deepEqual(JSON.parse(results[0].data), { from: mail.from, to: [mail.to], subject: "Hello", text: "Hi", attachments: ["note.pdf"] }, "attachments by name only");
    assert.deepEqual(outside, []);
  } finally { await runtime.dispose(); }
});

test("a provider's secret added to staging by mistake is never seen, and calls fail politely", async () => {
  const slack = await site.json("POST", ORIGIN + "/api/admin/wholesale/order-emails/slack-test", {}, owner);
  assert.ok(slack.status >= 400 && slack.status < 503 && slack.data?.message, slack.raw);
  assert.doesNotMatch(slack.raw, /hooks\.slack|hook/);
  // The shop's accounts are kept by an outside service.
  const shop = await site.json("POST", ORIGIN + "/consumer-auth/login", { email: "sam@example.com", password: "made-up-password" });
  assert.equal(shop.status, 503, shop.raw); assert.ok(shop.data.message);
  assert.ok(site.logs.some((line) => line.includes("staging_outbound_refused") && line.includes("chatgpt.site")), "refused by the guard");
  assert.doesNotMatch(site.logs.join("\n"), /made-up-password|sam@example\.com/);
});

test("the shop shows its built-in coffees, which its outside service can't give staging", async () => {
  const { status, data, raw } = await site.json("GET", ORIGIN + "/api/retail/products", undefined, owner);
  assert.equal(status, 200, raw); assert.ok(data.products.length > 12);
  for (const product of data.products) {
    assert.ok(product.id && product.name && product.available, product.id); assert.doesNotMatch(JSON.stringify(product), /https?:/);
    const page = await site.fetchAt(ORIGIN + `/shop/coffee/p/${product.id}/`, { cookie: owner });
    assert.equal(page.status, 200, product.id); assert.ok((await page.text()).includes(product.name.replaceAll("&", "&amp;")), product.name);
  }
  assert.equal((await site.fetchAt(ORIGIN + "/shop/coffee/p/no-such-coffee/", { cookie: owner })).status, 404);
});

test("scheduled jobs run once, for a staging admin, from staging's own page", async () => {
  const run = (cookie, body = "job=five-minute", origin = ORIGIN) => site.fetchAt(ORIGIN + "/staging/jobs", { method: "POST", cookie, headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body });
  assert.equal((await run(staff)).status, 403); assert.equal((await run(site.door)).status, 403);
  assert.equal((await run(owner, "job=five-minute", "https://evil.example")).status, 403);
  assert.equal((await run(owner, "job=constructor")).status, 400);
  assert.match(await (await site.fetchAt(ORIGIN + "/staging/jobs", { cookie: owner, headers: HTML })).text(), /Five-minute jobs/);
  const ran = await run(owner, "job=nightly");
  assert.equal(ran.status, 303, await ran.clone().text());
  const after = await (await site.fetchAt(ORIGIN + ran.headers.get("location"), { cookie: owner, headers: HTML })).text();
  assert.match(after, /<strong>Ran /); assert.match(after, /<li>[\w-]+ <small>/);
  const all = await run(owner, "job=");
  assert.equal(all.status, 303);
  const everything = await (await site.fetchAt(ORIGIN + all.headers.get("location"), { cookie: owner, headers: HTML })).text();
  assert.match(everything, /<li>[\w-]+ <small>/); assert.doesNotMatch(everything, /didn&#39;t finish|didn't finish/, everything.match(/<li>.*<\/li>/)?.[0]);
});

test("a new login shuts out every device, brings the made-up people with it, and a missing or bad one keeps staging closed", async () => {
  const next = makeLogin(), { salt, hash } = LOGIN.kept, db = await site.db();
  // Two people with the built-in password, as the sample data makes them, and one with their own.
  await db.prepare("INSERT INTO users (id,name,name_key,username,role,pin_hash,pin_salt,created_at,updated_at) VALUES ('5a3b1e000000000000000001','Made Up','made up','made.up','staff',?,?,1,1)").bind(hash, salt).run();
  await db.prepare("INSERT INTO wholesale_accounts (id,customer_id,username,password_hash,password_salt,must_change,active,approval_status,created_at,updated_at) VALUES ('5a3b1e01-0000-4000-8000-000000000001','c','made.cafe',?,?,0,1,'approved',1,1)").bind(hash, salt).run();
  try {
    // Even if a tester had changed the built-in admin's own password first.
    await db.prepare("UPDATE users SET pin_hash='p10000:theirs', pin_salt='theirs' WHERE username='strangers'").run();
    await site.setLogin(next.kept);
    assert.equal((await site.json("GET", ORIGIN + "/api/auth/me", undefined, owner)).data.code, "staging_closed");
    assert.equal((await site.enter(PASSWORD)).status, 401);
    const door = pair(await site.enter(next.password), "dev_staging_door");
    const login = (username, password, path = "/api/auth/login") => site.json("POST", ORIGIN + path, { username, password }, door);
    for (const [password, status] of [[next.password, 200], [PASSWORD, 401]]) {
      assert.equal((await login("made.up", password)).status, status);
      assert.equal((await login("made.cafe", password, "/api/wholesale/auth/login")).status, status);
    }
    assert.equal((await login("sam", "sam-password-1")).status, 200, "an account made by hand keeps its own");
    for (const bad of [{}, { salt }, { hash }, { salt: "", hash }, { salt: salt.toUpperCase().replace(/\d/g, "A"), hash }, { salt: salt + "0", hash }, { salt, hash: hash.slice(7) }, { salt, hash: hash.replace("p10000", "p1") }, { salt, hash: hash + "0" }, { salt, hash: PASSWORD }]) {
      await site.setLogin(bad);
      for (const [method, path] of [["GET", "/"], ["GET", "/api/auth/me"], ["GET", "/shared/core.js"], ["POST", "/staging/door"], ["GET", "/staging/door.js"], ["GET", "/staging/data"]]) {
        const shut = await site.fetchAt(ORIGIN + path, { method, cookie: owner, headers: { ...HTML, origin: ORIGIN }, ...(method === "POST" ? { body: "username=strangers&password=" + PASSWORD } : {}) });
        assert.equal(shut.status, 503, path); assert.match(await shut.text(), /Staging is closed.*It has no login\./s);
      }
    }
  } finally { await site.setLogin(LOGIN.kept); }
  assert.equal((await site.json("GET", ORIGIN + "/api/auth/me", undefined, owner)).data.user.name, "Staging admin");
});

test("the password and its hash are never sent back or logged, and the password is never kept", async () => {
  const answers = [];
  const note = async (response) => { answers.push(JSON.stringify([...response.headers]) + await response.text()); return response; };
  const from = { headers: { "cf-connecting-ip": "192.0.2.30" } }, get = (path, cookie = owner) => site.fetchAt(ORIGIN + path, { cookie, headers: HTML });
  await note(await get("/", "")); await note(await get("/staging/door.js", ""));
  for (const typed of [PASSWORD, PASSWORD + "x", PASSWORD.toUpperCase()]) await note(await site.enter(typed, from));
  await note(await site.enter(PASSWORD, { headers: { origin: "https://evil.example" } }));
  for (const body of [{ username: "strangers", password: PASSWORD }, { username: "strangers", password: PASSWORD + "x" }, { username: PASSWORD, password: PASSWORD }]) answers.push((await site.json("POST", ORIGIN + "/api/auth/login", body)).raw);
  for (const route of ["setup", "recover"]) answers.push((await site.json("POST", ORIGIN + "/api/auth/" + route, { username: "strangers", password: PASSWORD, code: PASSWORD })).raw);
  // What staging's own admin can look at, a backup and the error reports among them.
  for (const path of ["/staging/data", "/staging/data.js", "/staging/outbox", "/staging/jobs", "/api/auth/me", "/signin"]) await note(await get(path));
  for (const path of ["/api/admin/users", "/api/admin/overview", "/api/admin/errors", "/api/admin/activity", "/api/admin/security"]) await note(await get(path));
  const files = await site.runtime.getKVNamespace("FILES");
  for (const { name } of (await files.list()).keys) answers.push(name, await files.get(name, "text"));
  answers.push(...site.logs);
  const said = answers.join("\n"), db = await site.db();
  assert.ok(said.length > 5000);
  for (const secret of [PASSWORD, PASSWORD.replaceAll("-", ""), LOGIN.kept.salt, LOGIN.kept.hash, LOGIN.kept.hash.slice(7)]) assert.ok(!said.toLowerCase().includes(secret));
  const { results: tables } = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'").all();
  assert.ok(tables.length > 50);
  for (const { name } of tables) assert.ok(!JSON.stringify((await db.prepare(`SELECT * FROM "${name}"`).all()).results).toLowerCase().includes(PASSWORD), name);
});

test("seedAllowed says no to everyone but a signed-in staging admin", async () => {
  const env = { COOKIE_DOMAIN: "staffstrangerscoffee.com" };
  assert.equal(await staging.seedAllowed(env, new Request(ORIGIN)), false, "never with the live domain");
});

test("no variable or secret switches staging on in the ordinary build", async () => {
  const live = await startServer({ vars: { STRANGERS_STAGING: "true", STAGING: "true", STAGING_LOGIN_SALT: LOGIN.kept.salt, STAGING_LOGIN_HASH: LOGIN.kept.hash } });
  try {
    const page = await fetch(live.base + "/signin"), html = await page.text();
    assert.equal(page.status, 200);
    assert.doesNotMatch(html, /sc-staging|data-cookie-prefix|data-shop-origin|data-admin-origin/);
    assert.match(html, /<label for="scode">Setup code<\/label>/); assert.match(html, /<label for="rcode">Setup code<\/label>/);
    const auth = (route, body) => fetch(live.base + "/api/auth/" + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const admin = { name: "Alex Example", username: "alex", password: "alex-password-1" };
    // The setup code is still needed, and staging's password isn't one.
    for (const code of [undefined, "", PASSWORD]) {
      const refused = await auth("setup", { ...admin, code });
      assert.equal(refused.status, 403); assert.equal((await refused.json()).message, "That setup code isn't right. It's the secret saved in Cloudflare.");
    }
    assert.equal((await auth("login", { username: "strangers", password: PASSWORD })).status, 401);
    const made = await auth("setup", { ...admin, code: SETUP_CODE });
    assert.equal(made.status, 200);
    assert.equal((await auth("recover", { username: "alex", password: "alex-password-2", code: PASSWORD })).status, 403);
    assert.equal((await auth("recover", { username: "alex", password: "alex-password-2", code: SETUP_CODE })).status, 200);
    const cookies = made.headers.getSetCookie();
    assert.ok(cookies.some((c) => c.startsWith("sfbb_session="))); assert.ok(!cookies.some((c) => c.includes("dev_")));
    const cookie = cookies.filter((c) => /^sfbb_session=[^;]/.test(c)).pop().split(";")[0];
    for (const path of ["/staging/outbox", "/staging/jobs", "/staging/strip.css", "/staging/data", "/staging/door.js"]) {
      const missing = await fetch(live.base + path, { headers: { cookie }, redirect: "manual" });
      assert.notEqual(missing.status, 200, path);
    }
    assert.equal((await fetch(live.base + "/staging/door", { method: "POST", headers: { cookie }, body: "username=strangers&password=" + PASSWORD })).headers.getSetCookie().length, 0);
  } finally { await live.stop(); }
});
