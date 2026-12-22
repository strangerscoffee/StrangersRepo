// The private staging site (src/staging.ts), as it would be deployed: the private link, cookies kept apart from live's,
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
import { KEY, LINK, makeKey, origins, pair, sha256, startStaging } from "./staging-fixture.mjs";

const WRONG = makeKey();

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
  const made = await site.json("POST", origins.admin + "/api/admin/users", { name: "Sam Example", username, role, password: "temp-pass-1" }, owner);
  assert.equal(made.status, 200, made.raw);
  const own = await site.json("POST", origins.diary + "/api/auth/change", { username, password: "temp-pass-1", newPassword: "sam-password-1" });
  assert.equal(own.status, 200, own.raw);
  return `${site.door}; ${pair(own.response, "dev_sfbb_session")}`;
}

before(async () => {
  site = await startStaging({ vars: { SLACK_ORDERS_WEBHOOK_URL: "https://hooks.slack.com/services/made/up/hook", QUICKBOOKS_CLIENT_ID: "made-up" } });
  await site.open();
  const made = await site.json("POST", origins.diary + "/api/auth/setup", { name: "Alex Example", username: "alex", password: "alex-password-1" });
  assert.equal(made.status, 200, made.raw);
  owner = `${site.door}; ${pair(made.response, "dev_sfbb_session")}`;
  staff = await account("sam", "staff");
});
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

test("every address asks for the private link: pages get the box for it, everything else a plain 401", async () => {
  for (const [name, origin] of Object.entries(origins)) {
    const page = await site.fetchAt(origin + "/?a=1", { cookie: "", headers: HTML });
    assert.equal(page.status, 401, name);
    assert.match(await page.text(), /<form id="open" method="post" action="\/staging\/door"><input type="hidden" name="next" value="\/\?a=1">/);
    assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
    for (const path of ["/api/auth/me", "/api/health", "/_blob/x"]) {
      const api = await site.json("GET", origin + path, undefined, "");
      assert.equal(api.status, 401); assert.equal(api.data.code, "staging_closed"); assert.equal(api.response.headers.get("location"), null);
    }
    const write = await site.json("POST", origin + "/api/auth/login", { username: "alex", password: "alex-password-1" }, "");
    assert.equal(write.data.code, "staging_closed");
    for (const file of ["/shared/core.js", "/theme.css", "/logo.svg", "/staging/strip.css"]) assert.equal((await site.fetchAt(origin + file, { cookie: "" })).status, 401, file);
  }
  // A signed-in session doesn't stand in for the link, nor does a live cookie or a made-up door cookie.
  for (const cookie of [owner.split("; ")[1], `sfbb_session=${LIVE}`, "dev_staging_door=eyJlIjo5OTk5OTk5OTk5OTk5fQ.AAAA", site.door.replace(/.$/, (c) => c === "A" ? "B" : "A").replace("=", "=x")]) {
    assert.equal((await site.json("GET", origins.diary + "/api/auth/me", undefined, cookie)).data.code, "staging_closed");
  }
});

test("the live connection needs the private link, then a staging sign-in", async () => {
  const connect = (cookie) => site.fetchAt(origins.diary + "/api/live", { cookie, headers: { upgrade: "websocket", origin: origins.diary } });
  const shut = await connect("");
  assert.equal(shut.status, 401); assert.equal((await shut.json()).code, "staging_closed");
  assert.equal((await connect(site.door)).status, 401);
  const open = await connect(owner);
  assert.equal(open.status, 101);
  const got = []; open.webSocket.accept(); open.webSocket.addEventListener("message", (e) => got.push(String(e.data)));
  const saved = await site.json("POST", origins.diary + "/api/db/set", { path: "suppliers/s1", data: { name: "Example Supplies" } }, owner);
  assert.equal(saved.status, 200, saved.raw);
  for (let i = 0; i < 60 && !got.some((m) => m.startsWith("{")); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(got.some((m) => m.startsWith("{")), "told about the save");
  open.webSocket.close();
});

test("the door cookie covers all five addresses for 30 days, and only opens a page on the same address", async () => {
  const opened = await site.enter(KEY, { origin: origins.shop, next: "/coffee?size=1" });
  assert.equal(opened.status, 303); assert.equal(opened.headers.get("location"), "/coffee?size=1");
  const [cookie] = opened.headers.getSetCookie();
  assert.match(cookie, /^dev_staging_door=[\w-]+\.[\w-]+; Path=\/; Domain=dev\.staffstrangerscoffee\.com; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/);
  assert.ok(!cookie.includes(KEY));
  for (const next of ["https://evil.example/", "//evil.example/", "/\\evil.example", "/api/auth/me", "javascript:alert(1)", "/a/..//evil.example", "/staging/door", ""]) {
    assert.equal((await site.enter(KEY, { next })).headers.get("location"), "/", next);
  }
  for (const origin of Object.values(origins)) assert.notEqual((await site.fetchAt(origin + "/", { headers: HTML })).status, 401, origin);
  // Sent from another page.
  assert.equal((await site.enter(KEY, { headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await site.enter(KEY, { headers: { origin: "https://staffstrangerscoffee.com" } })).status, 403);
});

test("the whole link or just its key opens staging, and nothing else does", async () => {
  for (const link of [LINK, ` ${LINK}\n`, `${origins.rota}/staging/open#${KEY}`, "#" + KEY, KEY, KEY + " "]) assert.equal((await site.enter(link)).status, 303, link);
  const from = { headers: { "cf-connecting-ip": "192.0.2.9" } };
  for (const link of ["", "#", origins.diary + "/staging/open", LINK + "x", LINK.slice(0, -1), sha256(KEY), KEY.toLowerCase(), WRONG]) assert.equal((await site.enter(link, from)).status, 401, link);
});

test("anyone may load the link's page and its script, and neither holds anything", async () => {
  for (const origin of Object.values(origins)) {
    const page = await site.fetchAt(origin + "/staging/open", { cookie: "", headers: HTML }), html = await page.text();
    assert.equal(page.status, 200); assert.match(page.headers.get("content-security-policy"), /default-src 'none'.*; script-src 'self'$/);
    assert.equal(page.headers.get("cache-control"), "no-store"); assert.equal(page.headers.get("x-robots-tag"), "noindex, nofollow"); assert.equal(page.headers.get("referrer-policy"), "same-origin");
    assert.match(html, /<script src="\/staging\/open\.js"><\/script>/); assert.doesNotMatch(html, /<script(?! src=)/);
    const script = await site.fetchAt(origin + "/staging/open.js", { cookie: "" });
    assert.equal(script.status, 200); assert.match(script.headers.get("content-type"), /^text\/javascript/);
    assert.ok(!(html + await script.text()).includes(sha256(KEY)), "not even the hash");
  }
  // An added slash is the same page, on a device already in too: a redirect would carry the key on to another page.
  for (const cookie of ["", undefined]) {
    const page = await site.fetchAt(origins.diary + "/staging/open/", { cookie, headers: HTML });
    assert.equal(page.status, 200); assert.match(await page.text(), /<script src="\/staging\/open\.js">/);
  }
  assert.equal((await site.fetchAt(origins.diary + "/staging/open", { method: "POST", cookie: "", headers: { origin: origins.diary }, body: "link=" + KEY })).status, 401);
});

test("the closed page says which commit staging is serving, and the go-live check reads it from outside", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "strangers-staging-assets-")), commit = "0123abcd".repeat(5);
  await mkdir(join(folder, "_releases"));
  await writeFile(join(folder, "_releases/manifest.json"), JSON.stringify({ source: commit, current: "x", files: [] }));
  const released = await startStaging({ assets: folder });
  t.after(async () => { await released.stop(); await rm(folder, { recursive: true, force: true }); });
  const ask = (url, { method, headers }) => released.fetchAt(String(url), { method, headers, cookie: "" });
  for (const origin of Object.values(origins)) assert.equal(await readStagingRelease(origin, ask), commit, origin);
  assert.match(await (await released.fetchAt(origins.diary + "/staging/open", { cookie: "" })).text(), new RegExp(`<meta name="sc-release" content="${commit}">`));
  await assert.rejects(readStagingRelease(origins.diary, (url, { headers }) => site.fetchAt(String(url), { headers, cookie: "" })), /doesn't say which version/);
  await released.setLinkHash(null);
  await assert.rejects(readStagingRelease(origins.diary, ask), /closed or unavailable/);
});

test("the first admin needs no code, only the open door, and only once", async (t) => {
  const fresh = await startStaging();
  t.after(() => fresh.stop());
  const setup = (n, cookie, body = {}) => fresh.json("POST", origins.diary + "/api/auth/setup", { name: "Admin " + n, username: "admin." + n, password: "made-up-password", ...body }, cookie);
  const users = async () => (await (await fresh.db()).prepare("SELECT COUNT(*) AS n FROM users").first()).n;
  assert.equal((await setup(0, "")).data.code, "staging_closed");
  await fresh.open();
  assert.equal(await users(), 0);
  assert.equal((await setup(0, fresh.door, { password: "short" })).status, 400);
  assert.equal((await fresh.json("GET", origins.diary + "/api/auth/me")).data.setupNeeded, true);
  const tries = await Promise.all([1, 2, 3, 4, 5].map((n) => setup(n, fresh.door)));
  assert.deepEqual(tries.map((r) => r.status).sort(), [200, 409, 409, 409, 409]);
  assert.equal(await users(), 1);
  for (const body of [{}, { code: KEY }, { code: LINK }]) assert.equal((await setup(6, fresh.door, body)).data.code, "already_set_up");
  assert.equal(await users(), 1);
  assert.equal((await fresh.json("GET", origins.diary + "/api/auth/me")).data.setupNeeded, false);
});

test("a forgotten admin password takes the private link, and staging's sign-in page asks for that", async () => {
  const html = await (await site.fetchAt(origins.diary + "/signin", { headers: HTML })).text();
  assert.doesNotMatch(html, /setup code|SETUP_CODE|id="scode"/i);
  assert.match(html, /<label for="rcode">Private link<\/label>/); assert.match(html, /using staging's private link\. Everyone else: ask an admin\./);

  const made = await site.json("POST", origins.admin + "/api/admin/users", { name: "Kit Example", username: "kit", role: "admin", password: "temp-pass-1" }, owner);
  assert.equal(made.status, 200, made.raw);
  const recover = (code, password, ip = "192.0.2.20", cookie) => site.json("POST", origins.diary + "/api/auth/recover", { username: "kit", password, code }, cookie, { "cf-connecting-ip": ip });
  assert.equal((await recover(LINK, "kit-password-1", undefined, "")).data.code, "staging_closed");
  for (const [code, password] of [[LINK, "kit-password-1"], [KEY, "kit-password-2"]]) {
    assert.equal((await recover(code, password)).status, 200);
    assert.equal((await site.json("POST", origins.diary + "/api/auth/login", { username: "kit", password })).status, 200);
  }
  const wrong = await recover(WRONG, "kit-password-3");
  assert.equal(wrong.status, 403); assert.equal(wrong.data.message, "That isn't the link that opens staging now.");
  for (const code of [undefined, "", SETUP_CODE, sha256(KEY)]) assert.equal((await recover(code, "kit-password-3")).status, 403, String(code));
  const guesses = await Promise.all(Array.from({ length: 35 }, () => recover(WRONG, "kit-password-3", "192.0.2.21")));
  assert.equal(guesses.filter((r) => r.status === 403).length, 30); assert.equal(guesses.filter((r) => r.status === 429).length, 5);
});

test("wrong links are limited for each IP address, and right ones don't count", async () => {
  const from = (ip) => ({ headers: { "cf-connecting-ip": ip } });
  for (let i = 0; i < 35; i++) assert.equal((await site.enter(KEY, from("192.0.2.1"))).status, 303);
  const wrong = await site.enter(WRONG, from("192.0.2.2"));
  assert.equal(wrong.status, 401); assert.match(await wrong.text(), /That link doesn&#39;t open staging/); assert.deepEqual(wrong.headers.getSetCookie(), []);
  const guesses = await Promise.all(Array.from({ length: 34 }, () => site.enter(WRONG, from("192.0.2.2"))));
  assert.equal(guesses.filter((r) => r.status === 401).length, 29, "30 in all");
  const limited = await site.enter(KEY, from("192.0.2.2"));
  assert.equal(limited.status, 429); assert.match(await limited.text(), /Wait 15 minutes/);
  assert.equal((await site.enter(KEY, from("192.0.2.3"))).status, 303);
});

test("one IPv6 connection's many addresses share a limit, and so do wrong links from everywhere", async () => {
  const from = (ip) => ({ headers: { "cf-connecting-ip": ip } }), db = await site.db();
  // Tries from the tests before this one can be in the quarter-hour before it.
  await db.prepare("DELETE FROM rate_limits WHERE ip = 'login:staging-door:everyone'").run();
  const wrong = await Promise.all(Array.from({ length: 40 }, (_, i) => site.enter(WRONG, from(`2001:db8:0:1::${(i + 1).toString(16)}`))));
  assert.equal(wrong.filter((r) => r.status === 401).length, 30, "30 for the connection");
  assert.equal((await site.enter(KEY, from("2001:0db8:0000:0001:aaaa:bbbb:cccc:dddd"))).status, 429, "the same one, written in full");
  assert.equal((await site.enter(KEY, from("2001:db8::1"))).status, 303, "another connection");

  const left = async () => (await db.prepare("SELECT SUM(n) AS n FROM rate_limits WHERE ip = 'login:staging-door:everyone'").first()).n;
  const before = await left();
  assert.ok(before >= 30);
  assert.equal((await site.enter(KEY, from("192.0.2.4"))).status, 303);
  assert.equal(await left(), before, "right ones don't count");
  await db.prepare("UPDATE rate_limits SET n = 300 WHERE ip = 'login:staging-door:everyone'").run();
  try {
    assert.equal((await site.enter(WRONG, from("192.0.2.5"))).status, 429);
    assert.equal(await left(), 300);
    assert.equal((await site.json("GET", origins.diary + "/api/auth/me", undefined, owner)).status, 200, "anyone already in stays in");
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
  const contact = await get(origins.shop + "/contact/");
  assert.match(contact, /<a href="https:\/\/shop\.dev\.staffstrangerscoffee\.com\/contact">the shop’s contact form<\/a>/);
  for (const url of [origins.shop + "/", origins.shop + "/contact/", origins.shop + "/coffee/", origins.shop + "/coffee/p/online-gift-card/", origins.wholesale + "/signin", origins.wholesale + "/terms", origins.wholesale + "/privacy", origins.diary + "/", origins.diary + "/orders", origins.diary + "/wholesale/", origins.rota + "/", origins.admin + "/"]) {
    const html = await get(url);
    assert.match(html, /id="sc-staging"/, url); assert.deepEqual(toLive(html), [], url);
  }
});

test("each live address has its place on staging, and other links are left alone", () => {
  const { stagingLink } = staging;
  for (const [live, ours] of [
    ["https://strangerscoffee.com/coffee/p/house-blend?a=1#b", origins.shop + "/coffee/p/house-blend?a=1#b"], ["http://www.strangerscoffee.com", origins.shop + "/"],
    ["https://preview.staffstrangerscoffee.com/checkout/", origins.shop + "/checkout/"], ["https://strangerscoffee.trade/#orders", origins.wholesale + "/#orders"],
    ["https://www.strangerscoffee.trade/", origins.wholesale + "/"], ["//staffstrangerscoffee.com/orders", origins.diary + "/orders"],
    ["https://rota.staffstrangerscoffee.com/", origins.rota + "/"], ["HTTPS://Admin.StaffStrangersCoffee.com/#people", origins.admin + "/#people"],
  ]) assert.equal(stagingLink(live), ours, live);
  for (const other of [...Object.values(origins), "/contact/", "#x", "", "mailto:sales@strangerscoffee.com", "https://www.instagram.com/strangerscoffee/", "https://strangerscoffee.com.example.com/", "https://[bad"]) assert.equal(stagingLink(other), null, other);
});

test("robots are told to stay out, everywhere", async () => {
  for (const origin of Object.values(origins)) {
    const robots = await site.fetchAt(origin + "/robots.txt", { cookie: "" });
    assert.equal(await robots.text(), "User-agent: *\nDisallow: /\n");
    for (const [path, cookie] of [["/", ""], ["/", owner], ["/robots.txt", ""], ["/shared/core.js", owner], ["/api/auth/me", owner], ["/nothing-here", owner]]) {
      assert.equal((await site.fetchAt(origin + path, { cookie, headers: HTML })).headers.get("x-robots-tag"), "noindex, nofollow", origin + path);
    }
  }
});

test("other addresses and plain http aren't served", async () => {
  assert.equal((await site.fetchAt("https://strangers-staging.example.workers.dev/", { cookie: "" })).status, 404);
  assert.equal((await site.fetchAt("https://staffstrangerscoffee.com/", { cookie: owner })).status, 404);
  const http = await site.fetchAt("http://dev.staffstrangerscoffee.com/orders?x=1", { cookie: "" });
  assert.equal(http.status, 301); assert.equal(http.headers.get("location"), "https://dev.staffstrangerscoffee.com/orders?x=1");
});

test("a live session cookie beside a staging one is ignored, and signing in or out never touches live's", async () => {
  const [door, session] = owner.split("; ");
  for (const cookie of [`sfbb_session=${LIVE}; ${owner}`, `${owner}; sfbb_session=${LIVE}`]) {
    const me = await site.json("GET", origins.diary + "/api/auth/me", undefined, cookie);
    assert.equal(me.data.user?.name, "Alex Example", me.raw);
  }
  assert.equal((await site.json("GET", origins.diary + "/api/auth/me", undefined, `${door}; sfbb_session=${LIVE}`)).data.user ?? null, null);
  // Even a real staging session under the live name isn't taken.
  assert.equal((await site.json("GET", origins.diary + "/api/auth/me", undefined, `${door}; ${session.replace("dev_", "")}`)).data.user ?? null, null);
  const signedIn = await site.json("POST", origins.diary + "/api/auth/login", { username: "alex", password: "alex-password-1" }, `${door}; sfbb_session=${LIVE}`);
  const out = await site.json("POST", origins.diary + "/api/auth/logout", {}, `${door}; ${pair(signedIn.response, "dev_sfbb_session")}; sfbb_session=${LIVE}`);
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

test("one staff sign-in covers the diary, orders, rota and admin; ordering keeps its own accounts, as on live", async () => {
  for (const origin of [origins.diary, origins.rota, origins.admin]) assert.equal((await site.json("GET", origin + "/api/auth/me", undefined, owner)).data.user.name, "Alex Example", origin);
  for (const url of [origins.diary + "/", origins.diary + "/orders", origins.rota + "/", origins.admin + "/"]) assert.equal((await site.fetchAt(url, { cookie: owner, headers: HTML })).status, 200, url);
  const wholesale = await site.fetchAt(origins.wholesale + "/", { cookie: owner, headers: HTML });
  assert.ok(new URL(wholesale.headers.get("location") ?? "/", origins.wholesale).origin === origins.wholesale);
  // Signed out, the rota sends people to staging's sign-in page, not live's.
  assert.equal((await site.fetchAt(origins.rota + "/", { headers: HTML })).headers.get("location"), "/signin");
  const rota = await site.fetchAt(origins.rota + "/signin", { headers: HTML });
  assert.match(rota.headers.get("location"), /^https:\/\/dev\.staffstrangerscoffee\.com\/signin\?next=https%3A%2F%2Frota\.dev\./);
});

test("pages carry the marker and staging's names, but not in a frame or for a script", async () => {
  const get = async (url, dest = "document") => (await site.fetchAt(url, { cookie: owner, headers: { ...HTML, "sec-fetch-dest": dest } })).text();
  for (const url of [origins.diary + "/", origins.diary + "/orders", origins.rota + "/", origins.admin + "/", origins.wholesale + "/signin", origins.shop + "/"]) {
    const html = await get(url);
    assert.equal(html.match(/id="sc-staging"/g)?.length, 1, url);
    assert.match(html, /<html[^>]* data-cookie-prefix="dev_"/); assert.match(html, /<body[^>]*><div id="sc-staging"/);
    for (const origin of Object.values(origins)) assert.ok(html.includes(`href="${origin}/"`), url + " links " + origin);
    const framed = await get(url, "iframe");
    assert.doesNotMatch(framed, /sc-staging|strip\.css/); assert.match(framed, /data-cookie-prefix="dev_"/);
    assert.doesNotMatch(await get(url, "empty"), /sc-staging/);
  }
  const diary = await site.fetchAt(origins.diary + "/", { cookie: owner, headers: HTML });
  assert.match(diary.headers.get("content-security-policy"), /script-src 'self';/); assert.equal(diary.headers.get("etag"), null);
  assert.match(await diary.text(), /\/_releases\/[0-9a-f]{20}\/shared\/core\.js|\/shared\/core\.js\?v=/, "fingerprints still work");
  const css = await site.fetchAt(origins.shop + "/staging/strip.css");
  assert.match(css.headers.get("content-type"), /text\/css/); assert.match(await css.text(), /@media not print/);
});

test("emails go to the outbox, which only a staging admin can read", async () => {
  const sent = await site.json("POST", origins.admin + "/api/admin/wholesale/order-emails/test", {}, owner);
  assert.equal(sent.status, 200, sent.raw);
  const list = await site.fetchAt(origins.diary + "/staging/outbox", { cookie: owner, headers: HTML });
  assert.equal(list.status, 200);
  const html = await list.text();
  const [, id] = /\/staging\/outbox\/(staging-[\w-]+)/.exec(html); assert.match(html, /Test order/);
  const message = await (await site.fetchAt(`${origins.diary}/staging/outbox/${id}`, { cookie: owner, headers: HTML })).text();
  assert.match(message, /<dt>To<\/dt><dd>/); assert.match(message, /See it as designed/);
  assert.match(message, /https:\/\/dev\.staffstrangerscoffee\.com\/orders/, "its links stay on staging"); assert.doesNotMatch(message, /https:\/\/staffstrangerscoffee\.com/);
  const designed = await site.fetchAt(`${origins.diary}/staging/outbox/${id}/html`, { cookie: owner, headers: HTML });
  const csp = designed.headers.get("content-security-policy");
  assert.match(csp, /default-src 'none'/); assert.match(csp, /sandbox/); assert.doesNotMatch(csp, /allow-scripts|allow-same-origin/);
  assert.doesNotMatch(await designed.text(), /sc-staging/);

  for (const path of ["/staging/outbox", `/staging/outbox/${id}`, `/staging/outbox/${id}/html`, "/staging/jobs"]) {
    assert.equal((await site.fetchAt(origins.diary + path, { cookie: staff, headers: HTML })).status, 403, path);
    assert.equal((await site.fetchAt(origins.diary + path, { headers: HTML })).headers.get("location"), "/signin?next=" + encodeURIComponent(path));
    assert.equal((await site.fetchAt(origins.admin + path, { cookie: owner, headers: HTML })).headers.get("location"), origins.diary + path);
  }
  assert.equal((await site.fetchAt(origins.diary + "/staging/outbox/staging-" + crypto.randomUUID(), { cookie: owner })).status, 404);
  assert.equal((await site.fetchAt(origins.diary + "/staging/nothing", { cookie: owner })).status, 404);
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
      } }, {});` },
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2022", external: ["cloudflare:*"], define: { STRANGERS_STAGING: "true" },
  });
  const outside = [];
  const runtime = new Miniflare({ host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false }, handleStructuredLogs() {}, workers: [{
    config: { name: "ways-out", compatibilityDate: "2026-10-01", manifest: { modulesRoot: ROOT, mainModule: "ways.mjs", modules: { "ways.mjs": { type: "esm", contents: bundle.text } } },
      assets: { directory: ROOT + "/public", runWorkerFirst: true, hasUserWorker: true }, env: { ASSETS: { type: "assets" }, DB: { type: "d1", name: "ways" }, STAGING_LINK_SHA256: { type: "text", value: sha256(KEY) } } },
    dev: { outboundService: { type: "fetcher", handler(request) { outside.push(request.url); throw new Error("outside"); } } },
  }] });
  try {
    const at = origins.diary;
    const door = await runtime.dispatchFetch(at + "/staging/door", { method: "POST", redirect: "manual", headers: { origin: at, "content-type": "application/x-www-form-urlencoded" }, body: "link=" + KEY });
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
  const slack = await site.json("POST", origins.admin + "/api/admin/wholesale/order-emails/slack-test", {}, owner);
  assert.ok(slack.status >= 400 && slack.status < 503 && slack.data?.message, slack.raw);
  assert.doesNotMatch(slack.raw, /hooks\.slack|hook/);
  // The shop's accounts are kept by an outside service.
  const shop = await site.json("POST", origins.shop + "/consumer-auth/login", { email: "sam@example.com", password: "made-up-password" });
  assert.equal(shop.status, 503, shop.raw); assert.ok(shop.data.message);
  assert.ok(site.logs.some((line) => line.includes("staging_outbound_refused") && line.includes("chatgpt.site")), "refused by the guard");
  assert.doesNotMatch(site.logs.join("\n"), /made-up-password|sam@example\.com/);
});

test("scheduled jobs run once, for a staging admin, from staging's own page", async () => {
  const run = (cookie, body = "job=five-minute", origin = origins.diary) => site.fetchAt(origins.diary + "/staging/jobs", { method: "POST", cookie, headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body });
  assert.equal((await run(staff)).status, 403); assert.equal((await run(site.door)).status, 403);
  assert.equal((await run(owner, "job=five-minute", "https://evil.example")).status, 403);
  assert.equal((await run(owner, "job=constructor")).status, 400);
  assert.match(await (await site.fetchAt(origins.diary + "/staging/jobs", { cookie: owner, headers: HTML })).text(), /Five-minute jobs/);
  const ran = await run(owner, "job=nightly");
  assert.equal(ran.status, 303, await ran.clone().text());
  const after = await (await site.fetchAt(origins.diary + ran.headers.get("location"), { cookie: owner, headers: HTML })).text();
  assert.match(after, /<strong>Ran /); assert.match(after, /<li>[\w-]+ <small>/);
  const all = await run(owner, "job=");
  assert.equal(all.status, 303);
  const everything = await (await site.fetchAt(origins.diary + all.headers.get("location"), { cookie: owner, headers: HTML })).text();
  assert.match(everything, /<li>[\w-]+ <small>/); assert.doesNotMatch(everything, /didn&#39;t finish|didn't finish/, everything.match(/<li>.*<\/li>/)?.[0]);
});

test("a new link shuts everyone out, and a missing or bad hash keeps staging closed", async () => {
  try {
    await site.setLinkHash(sha256(WRONG));
    assert.equal((await site.json("GET", origins.diary + "/api/auth/me", undefined, owner)).data.code, "staging_closed");
    assert.equal((await site.enter(KEY)).status, 401); assert.equal((await site.enter(WRONG)).status, 303);
    for (const hash of [null, "", KEY, sha256(KEY).slice(1), sha256(KEY).toUpperCase(), sha256(KEY) + "0"]) {
      await site.setLinkHash(hash);
      for (const [method, path] of [["GET", "/"], ["GET", "/api/auth/me"], ["GET", "/shared/core.js"], ["POST", "/staging/door"], ["GET", "/staging/open"], ["GET", "/staging/open.js"], ["GET", "/staging/jobs"]]) {
        const shut = await site.fetchAt(origins.diary + path, { method, cookie: owner, headers: { ...HTML, origin: origins.diary }, ...(method === "POST" ? { body: "link=" + KEY } : {}) });
        assert.equal(shut.status, 503, `${hash} ${path}`); assert.match(await shut.text(), /Staging is closed.*It has no private link\./s);
      }
    }
  } finally { await site.setLinkHash(sha256(KEY)); }
  assert.equal((await site.json("GET", origins.diary + "/api/auth/me", undefined, owner)).data.user.name, "Alex Example");
});

test("the key is never kept or sent back: not in an answer, a cookie, the database, the file store or a log line", async () => {
  const answers = [];
  const note = async (response) => { answers.push(JSON.stringify([...response.headers]) + await response.text()); return response; };
  const from = { headers: { "cf-connecting-ip": "192.0.2.30" } };
  await note(await site.fetchAt(origins.diary + "/staging/open", { cookie: "", headers: HTML }));
  for (const link of [LINK, KEY]) await note(await site.enter(link, from));
  await note(await site.enter(LINK + "x", from)); await note(await site.enter(LINK, { headers: { origin: "https://evil.example" } }));
  for (const code of [LINK, LINK + "x"]) {
    const r = await site.json("POST", origins.diary + "/api/auth/recover", { username: "nobody.here", password: "made-up-password", code });
    assert.equal(r.status, code === LINK ? 404 : 403); answers.push(r.raw);
  }
  const db = await site.db(), { results: tables } = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'").all();
  assert.ok(tables.length > 50);
  for (const { name } of tables) answers.push(JSON.stringify((await db.prepare(`SELECT * FROM "${name}"`).all()).results));
  answers.push(JSON.stringify((await (await site.runtime.getKVNamespace("FILES")).list()).keys), ...site.logs);
  assert.ok(!answers.join("\n").includes(KEY));
});

test("seedAllowed says no to everyone but a signed-in staging admin", async () => {
  const env = { COOKIE_DOMAIN: "staffstrangerscoffee.com" };
  assert.equal(await staging.seedAllowed(env, new Request(origins.diary)), false, "never with the live domain");
});

test("no variable or secret switches staging on in the ordinary build", async () => {
  const live = await startServer({ vars: { STRANGERS_STAGING: "true", STAGING: "true", STAGING_LINK_SHA256: sha256(KEY) } });
  try {
    const page = await fetch(live.base + "/signin"), html = await page.text();
    assert.equal(page.status, 200);
    assert.doesNotMatch(html, /sc-staging|data-cookie-prefix|data-shop-origin|data-admin-origin/);
    assert.match(html, /<label for="scode">Setup code<\/label>/); assert.match(html, /<label for="rcode">Setup code<\/label>/);
    const auth = (route, body) => fetch(live.base + "/api/auth/" + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const admin = { name: "Alex Example", username: "alex", password: "alex-password-1" };
    // The setup code is still needed, and the private link isn't one.
    for (const code of [undefined, "", KEY, LINK]) {
      const refused = await auth("setup", { ...admin, code });
      assert.equal(refused.status, 403); assert.equal((await refused.json()).message, "That setup code isn't right. It's the secret saved in Cloudflare.");
    }
    const made = await auth("setup", { ...admin, code: SETUP_CODE });
    assert.equal(made.status, 200);
    assert.equal((await auth("recover", { username: "alex", password: "alex-password-2", code: LINK })).status, 403);
    const cookies = made.headers.getSetCookie();
    assert.ok(cookies.some((c) => c.startsWith("sfbb_session="))); assert.ok(!cookies.some((c) => c.includes("dev_")));
    const cookie = cookies.filter((c) => /^sfbb_session=[^;]/.test(c)).pop().split(";")[0];
    for (const path of ["/staging/outbox", "/staging/jobs", "/staging/strip.css", "/staging/open", "/staging/open.js"]) {
      const missing = await fetch(live.base + path, { headers: { cookie }, redirect: "manual" });
      assert.notEqual(missing.status, 200, path);
    }
    assert.equal((await fetch(live.base + "/staging/door", { method: "POST", headers: { cookie }, body: "link=" + KEY })).headers.getSetCookie().length, 0);
  } finally { await live.stop(); }
});
